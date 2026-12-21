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
import io
import zipfile
from collections.abc import AsyncIterator, Awaitable
from dataclasses import replace

import pytest

from mirage.io.types import ByteSource
from mirage.policy.base import Policy
from mirage.policy.types import Deny, VfsContext
from mirage.types import FileStat, MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.fault_ram import FaultRAM
from tests.fixtures.vfs_io import install, replaces


def _zip_entries(entries: tuple[tuple[str, bytes], ...]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, content in entries:
            zf.writestr(name, content)
    return buf.getvalue()


class VersionedArchiveVFS(RAMVFS):
    @property
    def _pins_ranges(self) -> bool:
        return True

    def __init__(self, archive: bytes, stale: bool) -> None:
        super().__init__()
        self._store.files["/archive.zip"] = archive
        self.stale = stale
        self.reads: list[tuple[int | None, str | None]] = []

    async def stat(self, path: PathSpec) -> FileStat:
        return replace(await super().stat(path), fingerprint="archive-version")

    def read(
        self,
        path: PathSpec,
        offset: int = 0,
        size: int | None = None,
        version: str | None = None,
    ) -> Awaitable[ByteSource] | AsyncIterator[bytes]:
        self.reads.append((size, version))
        if self.stale and len(self.reads) > 1:
            raise OSError(errno.EIO, "archive changed after stat")
        return super().read(path, offset, size)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("comment_size", "stale"), [(0, False), (65535, False), (65535, True)]
)
async def test_unzip_list_uses_versioned_archive_metadata(
    comment_size: int, stale: bool
):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive:
        archive.writestr("member.bin", bytes(256 * 1024))
        archive.comment = b"C" * comment_size
    body = buf.getvalue()
    vfs = VersionedArchiveVFS(body, stale)
    ws = Workspace({"/m": (vfs, MountMode.READ)})
    try:
        result = await ws.shell("unzip -l /m/archive.zip")
        stdout = await result.materialize_stdout()
        stderr = await result.materialize_stderr()
    finally:
        await ws.close()

    assert vfs.reads
    assert all(
        size is not None and version == "archive-version"
        for size, version in vfs.reads
    )
    assert sum(size or 0 for size, _ in vfs.reads) < len(body) // 2
    if stale:
        assert (result.exit_code, stdout) == (9, b"")
        assert b"Input/output error" in stderr
    else:
        assert (result.exit_code, stderr) == (0, b"")
        assert b"member.bin" in stdout
        if comment_size:
            assert b"C" * comment_size in stdout


@pytest.mark.asyncio
async def test_denied_initial_archive_range_tries_the_suffix():
    class RefuseTypedName(Policy):
        async def pre_vfs(self, ctx: VfsContext) -> Deny | None:
            if ctx.call.name == "read" and ctx.path.virtual == "/m/archive":
                return Deny("no reads")
            return None

    vfs = VersionedArchiveVFS(_zip_entries((("allowed", b"ok"),)), False)
    vfs._store.files["/archive"] = bytes(128 * 1024)
    ws = Workspace({"/m": vfs}, policies=[RefuseTypedName()])
    try:
        result = await ws.shell("unzip -l /m/archive")
        assert result.exit_code == 0
        assert "allowed" in await result.stdout_str()
        assert "Permission denied" in await result.stderr_str()
        assert vfs.reads == [(None, None)]
    finally:
        await ws.close()


def _read_only_unzip_mount() -> tuple[Workspace, RAMVFS]:
    vfs = RAMVFS()
    vfs._store.files["/a.zip"] = _zip_entries((("f.txt", b"hello\n"),))
    return Workspace({"/ro/": (vfs, MountMode.READ)}), vfs


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "unzip -t /ro/a.zip",
        "unzip -p /ro/a.zip f.txt",
    ],
)
async def test_a_read_only_mount_runs_unzip_where_it_writes_nothing(line: str):
    ws, vfs = _read_only_unzip_mount()
    before = dict(vfs._store.files)
    result = await ws.shell(line)
    await result.materialize_stdout()
    assert result.exit_code == 0
    assert vfs._store.files == before


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,code,stdout,stderr",
    [
        (
            "cd /ro && unzip a.zip",
            50,
            b"Archive:  a.zip\n",
            b"error:  cannot create f.txt\n        Read-only file system\n",
        ),
        (
            "unzip -d /ro/out /ro/a.zip",
            2,
            b"Archive:  /ro/a.zip\n",
            b"checkdir:  cannot create extraction directory: /ro/out\n"
            b"           Read-only file system\n",
        ),
    ],
)
async def test_a_read_only_mount_refuses_unzip_at_the_write(
    line: str, code: int, stdout: bytes, stderr: bytes
):
    # UnZip 6.00 on a read-only filesystem: a member it cannot create is
    # named as it would have made it (exit 50), an extraction directory it
    # cannot make ends the run (exit 2).
    ws, vfs = _read_only_unzip_mount()
    before = dict(vfs._store.files)
    result = await ws.shell(line)
    assert (
        result.exit_code,
        await result.materialize_stdout(),
        result.stderr,
    ) == (code, stdout, stderr)
    assert vfs._store.files == before


@replaces("read", filetype=".zip")
async def _rendered(accessor, path, **kwargs):
    return b"RENDERED"


@pytest.mark.asyncio
async def test_a_name_with_zip_added_reads_the_stored_archive():
    # The mount renders .zip reads; unzip opens a.zip for a, as it opens
    # a.zip typed, from the bytes the store holds.
    vfs = RAMVFS()
    vfs._store.files["/a.zip"] = _zip_entries((("f.txt", b"hello\n"),))
    ws = Workspace({"/m/": (vfs, MountMode.READ)})
    install(ws.mount("/m"), [_rendered])
    result = await ws.shell("unzip -p /m/a f.txt")
    out = await result.materialize_stdout()
    await ws.close()
    assert (result.exit_code, out) == (0, b"hello\n")


async def _shell(line: str) -> tuple[int, bytes, bytes]:
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        r = await ws.shell(
            "cd /data && printf '1\\n' > a; mkdir d; "
            "printf '1\\n' > d/a; printf '2\\n' > d/b; " + line
        )
        return (
            r.exit_code,
            await r.materialize_stdout(),
            await r.materialize_stderr(),
        )
    finally:
        await ws.close()


@pytest.mark.parametrize(
    ("line", "expected"),
    [
        pytest.param(
            "zip -q z.zip d/a; unzip -qj z.zip -d o; ls o",
            (0, b"a\n", b""),
            id="junk_paths",
        ),
        pytest.param(
            "mkdir U; echo 1 > U/F; zip -q z.zip U/F; unzip -qLL z.zip "
            "-d o; ls o o/u",
            (0, b"o:\nu\n\no/u:\nf\n", b""),
            id="lower_names",
        ),
        pytest.param(
            "zip -q z.zip d/a; unzip -qC z.zip D/A -d o; echo rc=$?; ca"
            "t o/d/a",
            (0, b"rc=0\n1\n", b""),
            id="ignore_case",
        ),
        pytest.param(
            "zip -q z.zip d/a; echo c | zip -zq z.zip; unzip -qz z.zip",
            (0, b"c\n", b""),
            id="comment",
        ),
        pytest.param(
            "zip -q z.zip d/a; mkdir -p o/d; echo NEW > o/d/a; touch -d"
            " 2030-01-01T00:00:00Z o/d/a; unzip -qu z.zip -d o; cat o/d"
            "/a",
            (0, b"NEW\n", b""),
            id="update_keeps_newer",
        ),
    ],
)
@pytest.mark.asyncio
async def test_unzip_options_behave_as_pinned(
    line: str, expected: tuple[int, bytes, bytes]
) -> None:
    assert await _shell(line) == expected


def _bytes_of(src) -> bytes:
    if src is None:
        return b""
    if isinstance(src, bytes):
        return src

    async def drain() -> bytes:
        out = b""
        async for chunk in src:
            out += chunk
        return out

    return asyncio.run(drain())


def test_unzip_q(env):
    env.create_file("a.txt", b"hello")
    env.run("zip /data/out.zip /data/a.txt")
    result = env.run("unzip -q -d /data/ext /data/out.zip")
    assert result.strip() == "" or "inflating" not in result


def test_unzip_t(env):
    env.create_file("a.txt", b"hello")
    env.run("zip /data/out.zip /data/a.txt")
    result = env.run("unzip -t /data/out.zip")
    assert "OK" in result or "ok" in result.lower() or "No errors" in result


def test_unzip_l(env):
    env.create_file("a.txt", b"hello")
    env.run("zip /data/out.zip /data/a.txt")
    result = env.run("unzip -l /data/out.zip")
    assert "a.txt" in result


def test_unzip_p(env):
    env.create_file("a.txt", b"hello")
    env.run("zip /data/out.zip /data/a.txt")
    result = env.run("unzip -p /data/out.zip")
    assert "hello" in result


def test_unzip_o(env):
    env.create_file("a.txt", b"hello")
    env.run("zip out.zip a.txt")
    env.create_file("a.txt", b"changed")
    env.run("unzip -o out.zip")
    assert env.run("cat /data/a.txt") == "hello"


def test_unzip_p_member_selects_only_that_member(env):
    env.create_file("a.txt", b"hello\n")
    env.create_file("b.txt", b"world\n")
    env.run("zip /data/out.zip /data/a.txt /data/b.txt")
    result = env.run("unzip -p /data/out.zip data/a.txt")
    assert result == "hello\n"


def test_unzip_p_missing_member_exits_11(env):
    env.create_file("a.txt", b"hello\n")
    env.run("zip /data/out.zip /data/a.txt")
    env.ws._cwd = "/data"
    io = asyncio.run(env.ws.shell("unzip -p /data/out.zip NOSUCHFILE.xml"))
    assert io.exit_code == 11
    assert _bytes_of(io.stdout) == b""
    assert _bytes_of(io.stderr).decode() == (
        "caution: filename not matched:  NOSUCHFILE.xml\n"
    )


def test_unzip_extract_member_writes_only_that_member(env):
    env.create_file("a.txt", b"hello\n")
    env.create_file("b.txt", b"world\n")
    env.run("zip /data/out.zip /data/a.txt /data/b.txt")
    env.run("unzip -q /data/out.zip data/a.txt -d /data/ext")
    listing = env.run("ls /data/ext/data")
    assert "a.txt" in listing
    assert "b.txt" not in listing


def test_unzip_p_member_is_not_resolved_as_a_path():
    ws = Workspace(
        {
            "/": (RAMVFS(), MountMode.WRITE),
            "/work": (RAMVFS(), MountMode.WRITE),
        },
        mode=MountMode.WRITE,
    )
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("xl/workbook.xml", b"WORKBOOK-CONTENT\n")
        zf.writestr("docProps/app.xml", b"APPXML-CONTENT\n")
    asyncio.run(ws.shell("tee /work/book.zip", stdin=buf.getvalue()))
    ws._cwd = "/"
    result = asyncio.run(ws.shell("unzip -p /work/book.zip xl/workbook.xml"))
    assert result.exit_code == 0
    assert _bytes_of(result.stdout) == b"WORKBOOK-CONTENT\n"
    result = asyncio.run(ws.shell("unzip -p /work/book.zip NOSUCHFILE.xml"))
    assert result.exit_code == 11
    assert _bytes_of(result.stdout) == b""


GNU_UNZIP_REFUSALS = [
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; unzip f; echo rc=$?",
        "rc=9\n",
        "error:  cannot open zipfile [ f ]\n"
        "        Permission denied\n"
        "unzip:  cannot find or open f, f.zip or f.ZIP.\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; unzip -l f; echo rc=$?",
        "rc=9\n",
        "error:  cannot open zipfile [ f ]\n"
        "        Permission denied\n"
        "unzip:  cannot find or open f, f.zip or f.ZIP.\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; unzip -p f; echo rc=$?",
        "rc=9\n",
        "error:  cannot open zipfile [ f ]\n        Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; unzip -q f; echo rc=$?",
        "rc=9\n",
        "error:  cannot open zipfile [ f ]\n"
        "        Permission denied\n"
        "unzip:  cannot find or open f, f.zip or f.ZIP.\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; unzip -t f; echo rc=$?",
        "error:  cannot open zipfile [ f ]\n"
        "        Permission denied\n"
        "unzip:  cannot find or open f, f.zip or f.ZIP.\n"
        "rc=9\n",
        "",
        0,
    ),
    (
        [
            ("read", "/f.zip", "EACCES"),
        ],
        "printf 'a\\n' > f.zip; unzip f; echo rc=$?",
        "rc=9\n",
        "error:  cannot open zipfile [ f.zip ]\n"
        "        Permission denied\n"
        "unzip:  cannot find or open f, f.zip or f.ZIP.\n",
        0,
    ),
    (
        [
            ("read", "/f.zip", "EACCES"),
            ("read", "/f", "EACCES"),
        ],
        "printf 'x\\n' > f; printf 'x\\n' > f.zip; unzip f; echo rc=$?",
        "rc=9\n",
        "error:  cannot open zipfile [ f ]\n"
        "        Permission denied\n"
        "error:  cannot open zipfile [ f.zip ]\n"
        "        Permission denied\n"
        "unzip:  cannot find or open f, f.zip or f.ZIP.\n",
        0,
    ),
    (
        [
            ("write", "/d/f", "EACCES"),
            ("create", "/d/f", "EACCES"),
        ],
        "printf a > f; "
        "zip -q t.zip f; "
        "mkdir d; "
        "unzip -q t.zip -d d; "
        "echo rc=$?",
        "rc=50\n",
        "error:  cannot create d/f\n        Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_UNZIP_REFUSALS
)
async def test_unzip_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from UnZip 6.00 (Info-ZIP) (debian:stable-slim) run as an unprivileged
    # user, each line in a fresh directory after a chmod that makes its
    # refusals; here the mount refuses the same calls instead.
    ws = Workspace({"/data": FaultRAM(faults)}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()
