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
import errno
import logging
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from functools import wraps

import pytest

import mirage.runtime.python.monty.fs as monty_fs
from mirage import RAMVFS, DiskVFS, MountMode, Workspace
from mirage.commands.config import Context
from mirage.errors.types import OperationNotSupportedError
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.io.types import materialize
from mirage.runtime.binding import WorkspaceBinding, answer_of
from mirage.runtime.files import RuntimeFiles
from mirage.runtime.python import MontyRuntime
from mirage.runtime.resolver import PrefixResolver
from mirage.runtime.types import RunAnswer
from mirage.types import ContentType, FileStat, FileType


class FakeDispatch:
    """Async dispatch stub backed by a dict of virtual files."""

    def __init__(
        self,
        files: dict[str, bytes],
        supports_append: bool = True,
        links: dict[str, str] | None = None,
        stat_mode: int | None = None,
        stat_modified: str | None = None,
        devices: set[str] | None = None,
        refuse_readdir: bool = False,
        refuse_readlink: bool = False,
        serves_tree: bool = False,
    ) -> None:
        self.files = files
        self.supports_append = supports_append
        self.links = dict(links or {})
        self.stat_mode = stat_mode
        self.stat_modified = stat_modified
        self.devices = set(devices or ())
        # A backend that serves stat but will not list, which is what a
        # deny rule on readdir alone leaves behind.
        self.refuse_readdir = refuse_readdir
        self.refuse_readlink = refuse_readlink
        # A backend that lists a subtree in one call, as S3 and SQL do.
        self.serves_tree = serves_tree
        self.writes: list[tuple[str, bytes]] = []
        self.appends: list[tuple[str, bytes]] = []
        self.pwrites: list[tuple[str, int, bytes]] = []
        self.trees: list[tuple[str, bool]] = []
        self.dirs: list[str] = []
        self.ops: list[str] = []

    def _tree(self, virtual: str, level: bool) -> dict[str, FileStat]:
        """Every entry below ``virtual`` (one level when ``level``),
        keyed below it, each with its row."""
        prefix = virtual.rstrip("/") + "/"
        found: dict[str, FileStat] = {}
        for p, data in self.files.items():
            if not p.startswith(prefix):
                continue
            parts = p[len(prefix) :].split("/")
            for depth in range(1, len(parts)):
                key = "/".join(parts[:depth])
                found[key] = FileStat(
                    name=prefix + key, type=FileType.DIRECTORY
                )
            found["/".join(parts)] = FileStat(
                name=p, size=len(data), type=FileType.FILE
            )
        if level:
            return {k: v for k, v in found.items() if "/" not in k}
        return found

    async def __call__(self, op, path, **kwargs):
        if kwargs.get("admit_only"):
            return None, None
        self.ops.append(op)
        virtual = path.virtual
        if op == "read":
            if virtual in self.devices:
                raise ValueError(
                    "cannot read an endless device without a size"
                )
            if virtual not in self.files:
                raise FileNotFoundError(virtual)
            return self.files[virtual], None
        if op == "stat":
            if virtual in self.devices:
                return FileStat(name=virtual, type=FileType.CHAR_DEVICE), None
            if virtual in self.files:
                return FileStat(
                    name=virtual,
                    size=len(self.files[virtual]),
                    type=FileType.FILE,
                    content=ContentType.TEXT,
                    mode=self.stat_mode,
                    modified=self.stat_modified,
                ), None
            if virtual in self.dirs:
                return FileStat(name=virtual, type=FileType.DIRECTORY), None
            raise FileNotFoundError(virtual)
        if op == "readdir":
            if self.refuse_readdir:
                raise PermissionError(errno.EACCES, "denied", virtual)
            # Full virtual paths, the file adapter's own shape.
            prefix = virtual.rstrip("/") + "/"
            names = set()
            for p in [*self.files, *self.devices]:
                if p.startswith(prefix):
                    names.add(prefix + p[len(prefix) :].split("/")[0])
            known = ("", "/", *self.dirs)
            if not names and virtual.rstrip("/") not in known:
                raise FileNotFoundError(virtual)
            return sorted(names), None
        if op == "write":
            data = await materialize(kwargs["data"])
            self.files[virtual] = data
            self.writes.append((virtual, data))
            return None, None
        if op == "append":
            if not self.supports_append:
                # What a backend without the op really raises (S3
                # registers write but not append).
                raise OperationNotSupportedError(
                    errno.ENOTSUP, "no op 'append'", virtual
                )
            data = kwargs["data"]
            self.files[virtual] = self.files.get(virtual, b"") + data
            self.appends.append((virtual, data))
            return None, None
        if op == "read_tree":
            self.trees.append((virtual, bool(kwargs.get("level"))))
            if not self.serves_tree:
                raise OperationNotSupportedError(
                    errno.ENOTSUP, "no op 'read_tree'", virtual
                )
            return self._tree(virtual, kwargs.get("level", False)), None
        if op == "pwrite":
            data = await materialize(kwargs["data"])
            offset = kwargs["offset"]
            held = self.files.get(virtual, b"")
            held = held.ljust(offset, b"\0")
            self.files[virtual] = (
                held[:offset] + data + held[offset + len(data) :]
            )
            self.pwrites.append((virtual, offset, data))
            return None, None
        if op == "create":
            self.files[virtual] = b""
            return None, None
        if op == "truncate":
            self.files[virtual] = b""
            return None, None
        if op == "unlink":
            self.files.pop(virtual, None)
            return None, None
        if op == "mkdir":
            self.dirs.append(virtual)
            return None, None
        if op == "rmdir":
            self.dirs = [d for d in self.dirs if d != virtual]
            return None, None
        if op == "rename":
            dst = kwargs["dst"].virtual
            if virtual in self.files:
                self.files[dst] = self.files.pop(virtual)
            return None, None
        if op == "readlink":
            if self.refuse_readlink:
                raise PermissionError(errno.EACCES, "denied", virtual)
            found = self.links.get(virtual)
            if found is None:
                raise OSError(errno.EINVAL, "not a symbolic link", virtual)
            return found, None
        raise ValueError(f"unexpected op {op}")


async def _run(runtime: MontyRuntime, code: str) -> RunAnswer:
    return await answer_of(
        lambda output, errors: runtime.execute(
            [], [], Context(flags={"c": code}), output=output, errors=errors
        )
    )


def test_monty_host_filesystem_invisible():
    runtime = MontyRuntime()
    result = asyncio.run(_run(runtime, "print(open('/etc/passwd').read())"))
    assert result.exit_code == 1
    assert b"FileNotFoundError" in result.stderr


def test_monty_stat_answers_from_the_mounts_own_row():
    # Monty stats out of its in-memory tree, where a materialized file
    # is a MemoryFile with 0o644 and the moment it was fetched. So a
    # chmod the shell made was invisible and every mounted file read as
    # modified just now; the file adapter's row holds both facts.
    dispatch = FakeDispatch(
        {"/s3/a.txt": b"hello"},
        stat_mode=0o600,
        stat_modified="2026-07-15T00:00:00Z",
    )
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: [])))
    result = asyncio.run(
        _run(
            runtime,
            "from pathlib import Path\n"
            "st = Path('/s3/a.txt').stat()\n"
            "print(oct(st.st_mode), int(st.st_mtime), st.st_size)",
        )
    )
    assert result.exit_code == 0
    assert result.stdout == b"0o100600 1784073600 5\n"


def test_monty_stat_reports_an_unknown_stamp_as_epoch_zero():
    # A backend with no timestamp answers 0, not the host clock: monty
    # substitutes time.time() for a mtime of None, which is how every
    # mounted file came to look freshly modified.
    dispatch = FakeDispatch({"/s3/a.txt": b"hi"})
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: [])))
    result = asyncio.run(
        _run(
            runtime,
            "from pathlib import Path\n"
            "print(int(Path('/s3/a.txt').stat().st_mtime))",
        )
    )
    assert result.exit_code == 0
    assert result.stdout == b"0\n"


def test_monty_reports_a_character_device_without_reading_it():
    dispatch = FakeDispatch({}, devices={"/dev/zero"})
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: [])))
    result = asyncio.run(
        _run(
            runtime,
            "from pathlib import Path\n"
            "p = Path('/dev/zero')\n"
            "print(p.exists(), p.is_file(), oct(p.stat().st_mode))",
        )
    )
    assert result.exit_code == 0, result.stderr
    assert result.stdout == b"True False 0o20666\n"


def test_monty_predicates_answer_from_the_row_not_a_listing():
    # A backend may serve a stat for a path it refuses to list, and the
    # row is the better answer anyway: it says what the path IS, where
    # a listing only says whether it opens. The file adapter asks stat first
    # and keeps the listing for the one path with no row of its own, a
    # directory a nested mount only implies. Pinned here because the
    # TypeScript twin asked the listing first and reported a served
    # stat as a refusal.
    dispatch = FakeDispatch({"/s3/d/f.txt": b"hi"}, refuse_readdir=True)
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: [])))
    result = asyncio.run(
        _run(
            runtime,
            "from pathlib import Path\n"
            "p = Path('/s3/d/f.txt')\n"
            "print(p.exists(), p.is_file(), p.is_dir())",
        )
    )
    assert result.exit_code == 0, result.stderr
    assert result.stdout == b"True True False\n"


def test_monty_append_sends_only_the_new_bytes():
    """An append must carry the delta, never the whole file.

    Monty hands the append hook the new text alone, so re-sending the
    accumulated content would make a write loop quadratic against the
    backend: N appends shipping O(N^2) bytes over N round trips.
    """
    dispatch = FakeDispatch({"/s3/log.txt": b"a"})
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: [])))
    result = asyncio.run(
        _run(
            runtime,
            "for part in ['b', 'c', 'd']:\n"
            "    with open('/s3/log.txt', 'a') as f:\n"
            "        f.write(part)",
        )
    )
    assert result.exit_code == 0, result.stderr
    assert dispatch.files["/s3/log.txt"] == b"abcd"
    assert dispatch.appends == [
        ("/s3/log.txt", b"b"),
        ("/s3/log.txt", b"c"),
        ("/s3/log.txt", b"d"),
    ]
    assert dispatch.writes == []


def test_monty_append_falls_back_when_the_mount_has_no_append_op():
    """A mount without `append` keeps working, via the full flush.

    S3 registers `write` but not `append`, so dispatching the delta
    unconditionally would turn a working `open(path, "a")` into a hard
    failure on those mounts.
    """
    dispatch = FakeDispatch({"/s3/log.txt": b"a"}, supports_append=False)
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: ["/s3/"])))
    result = asyncio.run(
        _run(
            runtime,
            "for part in ['b', 'c']:\n"
            "    with open('/s3/log.txt', 'a') as f:\n"
            "        f.write(part)",
        )
    )
    assert result.exit_code == 0, result.stderr
    assert dispatch.appends == []
    assert dispatch.files["/s3/log.txt"] == b"abc"
    # One probe per mount, not one per append.
    assert [p for p, _ in dispatch.writes] == ["/s3/log.txt", "/s3/log.txt"]


@pytest.mark.parametrize(
    ("mode", "parts"),
    [("wb", "[b'a', b'b', b'c']"), ("w", "['a', 'b', 'c']")],
)
def test_monty_write_loop_lands_once(mode, parts):
    """A write loop on one open file reaches the mount once.

    Monty hands every write on (a binary one with its position, a text
    one as an append) and says nothing at a close, so sending each on
    costs a backend call per write, and on a mount with no append or
    positioned write of its own (S3) a read and a rewrite of the whole
    file per write. The open's handle keeps them until they land, as a
    process's buffered file does.
    """
    dispatch = FakeDispatch({})
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: [])))
    result = asyncio.run(
        _run(
            runtime,
            f"with open('/s3/out.bin', '{mode}') as f:\n"
            f"    for part in {parts}:\n"
            "        f.write(part)",
        )
    )
    assert result.exit_code == 0, result.stderr
    assert dispatch.files["/s3/out.bin"] == b"abc"
    assert dispatch.pwrites == [("/s3/out.bin", 0, b"abc")]
    assert dispatch.appends == []


def test_monty_reads_what_it_wrote_before_the_file_lands():
    """A call after a write sees it, as a read after a flush does: what
    the open's handle holds lands before the guest's next other call."""
    dispatch = FakeDispatch({})
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: [])))
    result = asyncio.run(
        _run(
            runtime,
            "import os\n"
            "f = open('/s3/out.txt', 'w')\n"
            "f.write('one')\n"
            "print(open('/s3/out.txt').read(), os.path.getsize('/s3/out.txt'))\n"
            "f.write('two')\n"
            "print(open('/s3/out.txt').read())",
        )
    )
    assert result.exit_code == 0, result.stderr
    assert result.stdout == b"one 3\nonetwo\n"
    assert dispatch.files["/s3/out.txt"] == b"onetwo"


class RefusingPwriteDispatch(FakeDispatch):
    """A mount that takes an open's create and refuses its writes."""

    async def __call__(self, op, path, **kwargs):
        if op == "pwrite":
            raise PermissionError(
                errno.EACCES, "Permission denied", path.virtual
            )
        return await super().__call__(op, path, **kwargs)


def test_monty_reports_a_file_that_cannot_land_at_the_runs_end():
    """Writes still held at the end land as the process's exit lands
    them; one that cannot fails the run and names the file, as a
    process's failed flush at exit does."""
    dispatch = RefusingPwriteDispatch({})
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: [])))
    result = asyncio.run(
        _run(
            runtime,
            "f = open('/s3/out.txt', 'w')\nf.write('x')\nprint('done')",
        )
    )
    assert result.stdout == b"done\n"
    assert result.exit_code == 1
    assert result.stderr.startswith(b"monty: /s3/out.txt: ")
    assert b"Permission denied" in result.stderr


def test_monty_raises_a_landing_that_fails_at_the_next_call():
    """A landing made for the guest's next call raises there, as
    CPython raises at the call that flushes."""
    dispatch = RefusingPwriteDispatch({})
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: [])))
    result = asyncio.run(
        _run(
            runtime,
            "import os\n"
            "f = open('/s3/out.txt', 'w')\n"
            "f.write('x')\n"
            "try:\n"
            "    os.path.exists('/s3/other')\n"
            "except OSError as exc:\n"
            "    print('OSError', exc)",
        )
    )
    assert result.exit_code == 0, result.stderr
    assert result.stdout == (
        b"OSError [Errno 13] Permission denied: '/s3/out.txt'\n"
    )


class OnceRefusingPwriteDispatch(FakeDispatch):
    """A mount that refuses the first write it is sent and takes the rest."""

    refused = False

    async def __call__(self, op, path, **kwargs):
        if op == "pwrite" and not self.refused:
            self.refused = True
            raise PermissionError(
                errno.EACCES, "Permission denied", path.virtual
            )
        return await super().__call__(op, path, **kwargs)


def test_monty_a_refused_landing_never_lands_later():
    """The handle whose landing was refused goes without landing again,
    so the bytes the guest was told failed never reach the file, as a
    failed fsync leaves nothing for close to write."""
    dispatch = OnceRefusingPwriteDispatch({})
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: [])))
    result = asyncio.run(
        _run(
            runtime,
            "import os\n"
            "f = open('/s3/out.txt', 'w')\n"
            "f.write('x')\n"
            "try:\n"
            "    os.path.exists('/s3/other')\n"
            "except OSError as exc:\n"
            "    print(type(exc).__name__)",
        )
    )
    assert result.exit_code == 0, result.stderr
    assert result.stdout == b"PermissionError\n"
    assert dispatch.files["/s3/out.txt"] == b""
    assert dispatch.pwrites == []


@pytest.mark.asyncio
async def test_monty_lands_what_an_interrupted_run_wrote(monkeypatch):
    """A run cut off while it holds a file open still lands what it
    wrote there, as a killed process's writes reach its files."""
    wrote = asyncio.Event()
    pwrite = RuntimeFiles.pwrite

    async def watched(self, *args, **kwargs):
        await pwrite(self, *args, **kwargs)
        wrote.set()

    monkeypatch.setattr(RuntimeFiles, "pwrite", watched)
    ws = Workspace(
        {"/data": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        code = (
            "f = open('/data/out.txt', 'w')\n"
            "f.write('kept')\n"
            "while True:\n"
            "    pass\n"
        )
        run = asyncio.ensure_future(
            ws.shell('python3 -c "$CODE"', env={"CODE": code})
        )
        await asyncio.wait_for(wrote.wait(), 30)
        run.cancel()
        with pytest.raises(asyncio.CancelledError):
            await run
        result = await ws.shell("cat /data/out.txt")
        assert await result.stdout_str() == "kept"
    finally:
        await ws.close()


class RefusingOneFileDispatch(FakeDispatch):
    """A mount that refuses the writes to one file and takes the rest."""

    async def __call__(self, op, path, **kwargs):
        if op == "pwrite" and path.virtual == "/s3/a.txt":
            raise PermissionError(
                errno.EACCES, "Permission denied", path.virtual
            )
        return await super().__call__(op, path, **kwargs)


@pytest.mark.asyncio
async def test_monty_a_cancel_during_the_runs_end_joins_its_landing(
    monkeypatch, caplog
):
    """A cancel that reaches a run while its end lands the files the
    guest held joins that landing: a file it had not reached yet still
    lands, and one that cannot is reported."""
    closing = asyncio.Event()
    go = asyncio.Event()
    close = RuntimeFiles.close

    async def held(self, fh):
        if not closing.is_set():
            closing.set()
            await go.wait()
        await close(self, fh)

    monkeypatch.setattr(RuntimeFiles, "close", held)
    dispatch = RefusingOneFileDispatch({})
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: [])))
    run = asyncio.ensure_future(
        _run(
            runtime,
            "a = open('/s3/a.txt', 'w')\n"
            "b = open('/s3/b.txt', 'w')\n"
            "a.write('A')\n"
            "b.write('B')\n",
        )
    )
    await asyncio.wait_for(closing.wait(), 30)
    with caplog.at_level(
        logging.WARNING, logger="mirage.runtime.python.monty.execution"
    ):
        run.cancel()
        await asyncio.sleep(0)
        go.set()
        with pytest.raises(asyncio.CancelledError):
            await run
    assert dispatch.files == {"/s3/a.txt": b"", "/s3/b.txt": b"B"}
    warned = [
        r
        for r in caplog.records
        if r.name == "mirage.runtime.python.monty.execution"
    ]
    assert [r.levelno for r in warned] == [logging.WARNING]
    said = warned[0].getMessage()
    assert said.startswith("monty: an interrupted run's file did not land: ")
    assert "/s3/a.txt" in said and "Permission denied" in said


class FailingOneFileDispatch(FakeDispatch):
    """A mount whose client fails, not with an OSError, on one file."""

    async def __call__(self, op, path, **kwargs):
        if op == "pwrite" and path.virtual == "/s3/a.txt":
            raise RuntimeError("upstream 502 Bad Gateway")
        return await super().__call__(op, path, **kwargs)


def test_monty_lands_every_file_past_one_whose_client_fails():
    """A file whose landing fails with any error is reported, and the
    files after it still land."""
    dispatch = FailingOneFileDispatch({})
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: [])))
    result = asyncio.run(
        _run(
            runtime,
            "a = open('/s3/a.txt', 'w')\n"
            "b = open('/s3/b.txt', 'w')\n"
            "a.write('A')\n"
            "b.write('B')\n",
        )
    )
    assert result.exit_code == 1
    assert result.stderr == b"monty: /s3/a.txt: upstream 502 Bad Gateway\n"
    assert dispatch.files["/s3/b.txt"] == b"B"


def test_monty_lands_what_a_run_wrote_when_its_output_fails():
    """A sink that fails ends the run with its error, and the file the
    program held open still lands."""
    dispatch = FakeDispatch({})
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: [])))

    async def broken(_data):
        raise BrokenPipeError(errno.EPIPE, "Broken pipe")

    code = "f = open('/s3/out.txt', 'w')\nf.write('kept')\nprint('x')"
    with pytest.raises(BrokenPipeError):
        asyncio.run(
            runtime.execute(
                [],
                [],
                Context(flags={"c": code}),
                output=broken,
                errors=broken,
            )
        )
    assert dispatch.files["/s3/out.txt"] == b"kept"


@pytest.mark.asyncio
async def test_monty_file_call_holds_no_thread_the_mounts_io_needs(tmp_path):
    """A file call is awaited on the loop and holds no thread.

    A disk mount reads on the loop's default executor, so a call that
    blocked a thread of that executor while it waited would hold the one
    thread the read needs.
    """
    asyncio.get_running_loop().set_default_executor(
        ThreadPoolExecutor(max_workers=1)
    )
    (tmp_path / "f").write_text("hello")
    ws = Workspace(
        {"/d": DiskVFS(root=str(tmp_path))},
        mode=MountMode.EXEC,
        machines=[MontyRuntime()],
    )
    try:
        said = await asyncio.wait_for(
            ws.shell("python3 -c 'print(open(\"/d/f\").read())'"), 30
        )
        assert (said.exit_code, said.stdout) == (0, b"hello\n")
    finally:
        await ws.close()


@pytest.mark.parametrize(
    "read_first", [True, False], ids=["read-first", "never-read"]
)
def test_monty_mkdir_on_a_file_raises_even_under_exist_ok(read_first):
    """`exist_ok` forgives a directory, never a file.

    Pinned against CPython: `Path('a.txt').mkdir(exist_ok=True)` over a
    regular file raises FileExistsError, and only an existing directory
    is quiet. The file need not be in the tree yet for mkdir to refuse
    it.

    Args:
        read_first (bool): whether the guest reads the file before the
            mkdir.
    """
    dispatch = FakeDispatch({"/s3/a.txt": b"hi"})
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: ["/s3/"])))
    read = "Path('/s3/a.txt').read_text()\n" if read_first else ""
    code = (
        "from pathlib import Path\n"
        + read
        + "Path('/s3/a.txt').mkdir(exist_ok=True)"
    )
    result = asyncio.run(_run(runtime, code))
    assert result.exit_code == 1
    assert b"FileExistsError" in result.stderr
    assert dispatch.dirs == []


def test_monty_a_dangling_link_is_a_link_though_it_does_not_exist():
    # The stat follows the link and misses, so `exists()` is False, but
    # the name plane still holds the link: the miss was the target's.
    dispatch = FakeDispatch({}, links={"/s3/dangling": "/s3/gone"})
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: [])))
    code = (
        "from pathlib import Path\n"
        "p = Path('/s3/dangling')\n"
        "print(p.exists(), p.is_symlink())"
    )
    result = asyncio.run(_run(runtime, code))
    assert result.exit_code == 0, result.stderr
    assert result.stdout == b"False True\n"


def test_monty_a_refused_readlink_is_not_read_as_not_a_link():
    # CPython's `Path.is_symlink` swallows only its `_ignore_error` list
    # and re-raises PermissionError; False would be an answer the guest
    # cannot tell from the truth.
    dispatch = FakeDispatch({"/s3/x": b"1"}, refuse_readlink=True)
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: [])))
    code = "from pathlib import Path\nPath('/s3/x').is_symlink()"
    result = asyncio.run(_run(runtime, code))
    assert result.exit_code == 1
    assert b"PermissionError: [Errno 13] Permission denied: '/s3/x'" in (
        result.stderr
    )


def test_monty_walk_lists_each_directory_once():
    # Monty's default scan probes every entry three times (is_dir,
    # is_file, is_symlink); the listing already stat'd each one, so a
    # walk costs one readdir per directory and a readlink for its root.
    dispatch = FakeDispatch(
        {
            "/s3/a.txt": b"a",
            "/s3/sub/b.txt": b"b",
            "/s3/sub/deep/c.txt": b"c",
        }
    )
    dispatch.dirs.extend(["/s3", "/s3/sub", "/s3/sub/deep"])
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: [])))
    code = (
        "import os\n"
        "print([(d, sorted(ds), sorted(fs)) for d, ds, fs in os.walk('/s3')])"
    )
    result = asyncio.run(_run(runtime, code))
    assert result.exit_code == 0, result.stderr
    assert result.stdout == (
        b"[('/s3', ['sub'], ['a.txt']), ('/s3/sub', ['deep'], ['b.txt']),"
        b" ('/s3/sub/deep', [], ['c.txt'])]\n"
    )
    assert dispatch.ops.count("readdir") == 3
    assert dispatch.ops.count("readlink") == 1


async def _walk_counting(monkeypatch) -> tuple[str, Counter[str]]:
    calls: Counter[str] = Counter()
    ram = RAMVFS()
    for name in ("readdir", "read_tree"):
        found = getattr(ram, name)

        @wraps(found)
        async def counted(*args, _found=found, _name=name, **kwargs):
            calls[_name] += 1
            return await _found(*args, **kwargs)

        monkeypatch.setattr(ram, name, counted)
    ws = Workspace(
        {"/data": ram}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        await ws.shell(
            "mkdir -p /data/sub/deep && echo a > /data/a.txt"
            " && echo b > /data/sub/b.txt && echo c > /data/sub/deep/c.txt"
        )
        calls.clear()
        code = (
            "import os\n"
            "from pathlib import Path\n"
            "print([(d, ds, fs) for d, ds, fs in os.walk('/data')])\n"
            "print(sorted(str(p) for p in Path('/data').rglob('*.txt')))"
        )
        result = await ws.shell('python3 -c "$CODE"', env={"CODE": code})
        return await result.stdout_str(), calls
    finally:
        await ws.close()


def test_monty_walk_reads_a_subtree_once_where_the_mount_answers_one(
    monkeypatch,
):
    """A walk to the bottom takes the read `find` takes: the whole
    subtree in one answer, so no directory is listed and no entry
    stat'd, and the tree comes back as the listings gave it."""
    out, calls = asyncio.run(_walk_counting(monkeypatch))
    assert out == (
        "[('/data', ['sub'], ['a.txt']), ('/data/sub', ['deep'], ['b.txt']),"
        " ('/data/sub/deep', [], ['c.txt'])]\n"
        "['/data/a.txt', '/data/sub/b.txt', '/data/sub/deep/c.txt']\n"
    )
    assert calls["read_tree"] == 2
    assert calls["readdir"] == 0


def test_monty_glob_to_a_depth_lists_instead_of_reading_the_subtree():
    """A scan that stops at a depth lists the directories it reaches,
    each classified by the mount's own listing, rather than reading a
    whole subtree for the levels it uses."""
    dispatch = FakeDispatch(
        {"/s3/a/x.txt": b"x", "/s3/a/deep/y.txt": b"y"}, serves_tree=True
    )
    dispatch.dirs.extend(["/s3", "/s3/a", "/s3/a/deep"])
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: [])))
    result = asyncio.run(
        _run(
            runtime,
            "from pathlib import Path\n"
            "print(sorted(str(p) for p in Path('/s3').glob('*/*.txt')))",
        )
    )
    assert result.exit_code == 0, result.stderr
    assert result.stdout == b"['/s3/a/x.txt']\n"
    assert all(level for _, level in dispatch.trees)
    assert "stat" not in dispatch.ops[dispatch.ops.index("readdir") :]


def test_monty_scan_kinds_an_entry_the_listing_could_not_stat():
    # A directory the mount only implies has no row of its own, so its
    # listing stat fails; the scan asks the view, as `is_dir` would.
    dispatch = FakeDispatch({"/s3/a.txt": b"a", "/s3/sub/b.txt": b"b"})
    dispatch.dirs.append("/s3")
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: [])))
    code = (
        "import os\n"
        "from pathlib import Path\n"
        "print(sorted((e.name, e.is_dir(), e.is_file())"
        " for e in os.scandir('/s3')))\n"
        "print(sorted(str(p) for p in Path('/s3').rglob('*.txt')))"
    )
    result = asyncio.run(_run(runtime, code))
    assert result.exit_code == 0, result.stderr
    assert result.stdout == (
        b"[('a.txt', False, True), ('sub', True, False)]\n"
        b"['/s3/a.txt', '/s3/sub/b.txt']\n"
    )


def test_monty_scan_of_a_missing_directory():
    # scandir raises the miss; walk and glob absorb it, as CPython's do.
    runtime = MontyRuntime()
    runtime.bind(
        WorkspaceBinding(FakeDispatch({}), PrefixResolver(lambda: []))
    )
    code = (
        "import os\n"
        "from pathlib import Path\n"
        "print(list(os.walk('/s3/nope')), list(Path('/s3/nope').glob('*')))\n"
        "os.scandir('/s3/nope')"
    )
    result = asyncio.run(_run(runtime, code))
    assert result.exit_code == 1
    assert result.stdout == b"[] []\n"
    assert b"FileNotFoundError: [Errno 2] No such file or directory: " in (
        result.stderr
    )


def test_monty_a_scan_past_its_entry_cap_raises_runtime_error(monkeypatch):
    # An OSError would read as a directory that will not list, and the
    # walk would hand back a short tree as if it were the whole one.
    monkeypatch.setattr(monty_fs, "SCAN_MAX_ENTRIES", 2)
    dispatch = FakeDispatch({"/s3/a": b"a", "/s3/b": b"b", "/s3/c": b"c"})
    dispatch.dirs.append("/s3")
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: [])))
    result = asyncio.run(_run(runtime, "import os\nlist(os.walk('/s3'))"))
    assert result.exit_code == 1
    assert b"RuntimeError: directory scan exceeded 2 entries" in (
        result.stderr
    )


def test_monty_scan_asks_the_view_about_an_entry_outside_it():
    # A file beside the mounts lists, but the view withholds it, so
    # `is_file` says no; the scan must not offer it as a regular file.
    dispatch = FakeDispatch({"/s3/a": b"a", "/hist": b"h"})
    dispatch.dirs.append("/s3")
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: ["/s3/"])))
    code = (
        "import os\n"
        "from pathlib import Path\n"
        "print(sorted((e.name, e.is_dir(), e.is_file())"
        " for e in os.scandir('/')))\n"
        "print(Path('/hist').is_file())"
    )
    result = asyncio.run(_run(runtime, code))
    assert result.exit_code == 0, result.stderr
    assert result.stdout == (
        b"[('hist', False, False), ('s3', True, False)]\nFalse\n"
    )


class StoppingDispatch(FakeDispatch):
    """Refuses one listing the way a stopped run refuses every call."""

    async def __call__(self, op, path, **kwargs):
        stopped = op == "readdir" and not kwargs.get("admit_only")
        if stopped and path.virtual.rstrip("/") == "/s3/b":
            raise asyncio.CancelledError()
        return await super().__call__(op, path, **kwargs)


def test_monty_scan_ends_at_a_stopped_run_instead_of_reading_on():
    # A stopped run's refusal is not a directory that will not list: the
    # scan ends there instead of listing the next directory.
    dispatch = StoppingDispatch({"/s3/a/x": b"x", "/s3/b/y": b"y"})
    dispatch.dirs.extend(["/s3", "/s3/a", "/s3/b"])
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: [])))
    result = asyncio.run(_run(runtime, "import os\nlist(os.walk('/s3'))"))
    assert result.exit_code == 1
    assert dispatch.ops.count("readdir") == 1


async def _walk_a_link_to_an_ancestor() -> str:
    ws = Workspace(
        {"/data": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        await ws.shell("mkdir -p /data/sub && ln -s /data /data/sub/up")
        code = (
            "import os\n"
            "d = [p for p, _, _ in os.walk('/data', followlinks=True)]\n"
            "print(len(d), max(p.count('/') for p in d))"
        )
        result = await ws.shell('python3 -c "$CODE"', env={"CODE": code})
        return await result.stdout_str()
    finally:
        await ws.close()


def test_monty_a_link_to_an_ancestor_stops_at_scan_link_depth():
    # Such a link never ends on its own; a walk that follows links and
    # names no depth stops SCAN_LINK_DEPTH levels down.
    depth = monty_fs.SCAN_LINK_DEPTH
    assert asyncio.run(_walk_a_link_to_an_ancestor()) == (
        f"{depth + 1} {depth + 1}\n"
    )


def test_a_naive_now_reads_the_sessions_zone():
    tokyo = monty_fs.MontyFs(None, {"TZ": "Asia/Tokyo"})
    shift = tokyo.datetime_now() - datetime.now(timezone.utc).replace(
        tzinfo=None
    )
    assert round(shift.total_seconds() / 3600) == 9
    assert tokyo.answers_clock
    assert not monty_fs.MontyFs(None, {}).answers_clock


def test_monty_refuses_a_file_past_the_memory_room_before_reading_it():
    dispatch = FakeDispatch({"/s3/big.bin": b"x" * 2_000_000})
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: ["/s3/"])))
    result = asyncio.run(
        run_with_memory(
            MemoryBudget(1_000_000, lambda: 0),
            _run(
                runtime,
                "try:\n"
                "    open('/s3/big.bin', 'rb').read(1)\n"
                "except MemoryError as exc:\n"
                "    print('MemoryError', exc)",
            ),
        )
    )
    assert result.stdout == b"MemoryError memory exhausted\n", result.stderr
    assert "read" not in dispatch.ops


def test_monty_reads_by_a_fresh_row_once_a_call_changed_the_file():
    """The row an open stat'd answers its read only until a call
    changes a file: a file past the memory room, replaced by one that
    fits before the read, is read."""
    dispatch = FakeDispatch({"/s3/big.bin": b"x" * 2_000_000})
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: ["/s3/"])))
    result = asyncio.run(
        run_with_memory(
            MemoryBudget(1_000_000, lambda: 0),
            _run(
                runtime,
                "from pathlib import Path\n"
                "f = open('/s3/big.bin', 'rb')\n"
                "Path('/s3/big.bin').write_bytes(b'small')\n"
                "print(f.read())",
            ),
        )
    )
    assert result.exit_code == 0, result.stderr
    assert result.stdout == b"b'small'\n"


class UnsizedDispatch(FakeDispatch):
    """A mount that does not know a file's size until it is read."""

    async def __call__(self, op, path, **kwargs):
        if op == "stat" and path.virtual in self.files:
            return FileStat(name=path.virtual, type=FileType.FILE), None
        return await super().__call__(op, path, **kwargs)


def test_monty_reads_an_unsized_file_once():
    """An open that only reads is a stat, which a mount that cannot size
    its files answers too, so the file is fetched by the read alone and
    never a second time to size it at the open."""
    dispatch = UnsizedDispatch({"/s3/a.json": b'{"x": 1}'})
    runtime = MontyRuntime()
    runtime.bind(WorkspaceBinding(dispatch, PrefixResolver(lambda: ["/s3/"])))
    result = asyncio.run(_run(runtime, "print(open('/s3/a.json').read())"))
    assert result.exit_code == 0, result.stderr
    assert result.stdout == b'{"x": 1}\n'
    assert dispatch.ops.count("read") == 1


def test_monty_refuses_an_unsized_file_past_the_memory_room_once_read():
    runtime = MontyRuntime()
    runtime.bind(
        WorkspaceBinding(
            UnsizedDispatch({"/s3/big.bin": b"x" * 2_000_000}),
            PrefixResolver(lambda: ["/s3/"]),
        )
    )
    result = asyncio.run(
        run_with_memory(
            MemoryBudget(1_000_000, lambda: 0),
            _run(
                runtime,
                "try:\n"
                "    open('/s3/big.bin', 'rb').read(1)\n"
                "except MemoryError as exc:\n"
                "    print('MemoryError', exc)",
            ),
        )
    )
    assert result.stdout == b"MemoryError memory exhausted\n", result.stderr


class RefusingReadDispatch(FakeDispatch):
    """A mount whose read is refused for memory partway, as a bounded
    machine read is."""

    async def __call__(self, op, path, **kwargs):
        if op == "read" and path.virtual in self.files:
            raise MemoryExhausted()
        return await super().__call__(op, path, **kwargs)


def test_monty_a_read_refused_for_memory_is_a_guest_memory_error():
    runtime = MontyRuntime()
    runtime.bind(
        WorkspaceBinding(
            RefusingReadDispatch({"/s3/a.bin": b"x"}),
            PrefixResolver(lambda: ["/s3/"]),
        )
    )
    result = asyncio.run(
        _run(
            runtime,
            "try:\n"
            "    open('/s3/a.bin', 'rb').read()\n"
            "except MemoryError as exc:\n"
            "    print('MemoryError', exc)",
        )
    )
    assert result.stdout == b"MemoryError memory exhausted\n", result.stderr


class StatlessDispatch(FakeDispatch):
    """A mount that serves a file's bytes but answers no stat for it."""

    async def __call__(self, op, path, **kwargs):
        if op == "stat" and path.virtual in self.files:
            raise OSError(errno.ENOTSUP, "stat not supported")
        return await super().__call__(op, path, **kwargs)


def test_monty_reads_a_file_whose_mount_answers_no_stat():
    runtime = MontyRuntime()
    runtime.bind(
        WorkspaceBinding(
            StatlessDispatch({"/s3/a.txt": b"hi"}),
            PrefixResolver(lambda: ["/s3/"]),
        )
    )
    result = asyncio.run(
        _run(
            runtime,
            "from pathlib import Path\nprint(Path('/s3/a.txt').read_text())",
        )
    )
    assert result.stdout == b"hi\n", result.stderr
