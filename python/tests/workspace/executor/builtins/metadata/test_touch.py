import pytest

from mirage.errors.types import CommandTimeoutError
from mirage.types import FileStat, MountMode, PathSpec
from mirage.utils.path import norm
from mirage.vfs.base import BaseVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.fault_ram import FaultRAM
from tests.fixtures.vfs_io import metadata_workspace as _make_ws
from tests.fixtures.vfs_io import run_text as _run


class _StatOnlyRAMVFS(RAMVFS):
    """RAM VFS with no write or setattr, standing in for an API
    backend that can stat but never create files."""

    setattr = BaseVFS.setattr
    write = BaseVFS.write


class _RejectingRAMVFS(RAMVFS):
    """RAM VFS whose upload fails with the store's own error, no
    ``OSError``: a Drive 503 or a botocore ``ClientError`` on commit."""

    def __init__(self, error: Exception, stats: bool = False):
        super().__init__()
        self.error = error
        self.stats = stats

    async def stat(self, path: PathSpec) -> FileStat:
        if self.stats:
            raise self.error
        return await super().stat(path)

    async def write(self, path: PathSpec, data: bytes) -> None:
        raise self.error


class _RemovedBeforeTimesRAMVFS(RAMVFS):
    """RAM VFS where another client removes a file between touch's create
    and the time set that follows, as an ``rm`` racing the ``touch`` that
    made it."""

    async def setattr(
        self,
        path: PathSpec,
        *,
        mode: int | None = None,
        uid: int | str | None = None,
        gid: int | str | None = None,
        atime: str | None = None,
        mtime: str | None = None,
    ) -> dict[str, int | str]:
        self._store.files.pop(norm(path.mount_path), None)
        return await super().setattr(
            path, mode=mode, uid=uid, gid=gid, atime=atime, mtime=mtime
        )


@pytest.mark.asyncio
async def test_touch_sets_mtime():
    ws = _make_ws()
    code, _, _ = await _run(ws, "touch -t 202603041200 /data/f.txt")
    assert code == 0
    _, out, _ = await _run(ws, "ls -l /data")
    assert "Mar  4  2026" in out


@pytest.mark.asyncio
async def test_touch_creates_missing_file():
    ws = _make_ws()
    code, _, _ = await _run(ws, "touch /data/new.txt")
    assert code == 0
    _, out, _ = await _run(ws, "ls /data")
    assert "new.txt" in out


@pytest.mark.asyncio
async def test_touch_no_create_flag():
    ws = _make_ws()
    code, _, _ = await _run(ws, "touch -c /data/ghost.txt")
    assert code == 0
    _, out, _ = await _run(ws, "ls /data")
    assert "ghost.txt" not in out


@pytest.mark.asyncio
async def test_touch_cannot_create_on_stat_only_mount():
    vfs = _StatOnlyRAMVFS()
    vfs._store.files["/f.txt"] = b"hello"
    ws = Workspace({"/data/": (vfs, MountMode.WRITE)}, mode=MountMode.WRITE)
    code, _, err = await _run(ws, "touch /data/new.txt")
    assert code == 1
    assert "cannot touch '/data/new.txt': Read-only file system" in err
    _, out, _ = await _run(ws, "ls /data")
    assert "new.txt" not in out


@pytest.mark.asyncio
async def test_touch_stat_only_mount_existing_file_uses_overlay():
    vfs = _StatOnlyRAMVFS()
    vfs._store.files["/f.txt"] = b"hello"
    ws = Workspace({"/data/": (vfs, MountMode.WRITE)}, mode=MountMode.WRITE)
    code, _, _ = await _run(ws, "touch -t 202603041200 /data/f.txt")
    assert code == 0
    st, _ = await ws.dispatch("stat", PathSpec.from_str_path("/data/f.txt"))
    assert st.modified == "2026-03-04T12:00:00Z"


@pytest.mark.asyncio
async def test_touch_r_relative_reference_resolves_against_cwd():
    ws = _make_ws()
    await _run(ws, "touch -t 202603041200 /data/f.txt")
    code, _, err = await _run(ws, "cd /data && touch -r f.txt new.txt")
    assert code == 0, err
    _, out, _ = await _run(ws, "ls -l /data")
    assert out.count("Mar  4  2026") == 2


@pytest.mark.asyncio
async def test_touch_reports_a_failed_upload_and_the_line_goes_on():
    vfs = _RejectingRAMVFS(RuntimeError("upload refused: 503"))
    ws = Workspace({"/data/": (vfs, MountMode.WRITE)}, mode=MountMode.WRITE)
    code, out, err = await _run(ws, 'touch /data/new.txt; echo "s=$?"')
    assert (code, out) == (0, "s=1\n")
    assert err == "touch: cannot touch '/data/new.txt': upload refused: 503\n"
    code, out, err = await _run(
        ws, "touch /data/new.txt 2>/dev/null || echo ran"
    )
    assert (code, out, err) == (0, "ran\n", "")


@pytest.mark.asyncio
async def test_touch_lets_a_timeout_on_upload_end_the_line():
    vfs = _RejectingRAMVFS(CommandTimeoutError("write", 1))
    ws = Workspace({"/data/": (vfs, MountMode.WRITE)}, mode=MountMode.WRITE)
    code, out, _ = await _run(ws, "touch /data/new.txt; echo after")
    assert (code, out) == (124, "")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stderr"),
    [
        (
            "touch -r /data/ref.txt /data/new.txt",
            "touch: failed to get attributes of '/data/ref.txt': "
            "stat refused: 503\n",
        ),
        (
            "touch /data/d/",
            "touch: setting times of '/data/d/': stat refused: 503\n",
        ),
    ],
)
async def test_touch_reports_a_refused_stat_and_the_line_goes_on(
    line: str, stderr: str
):
    vfs = _RejectingRAMVFS(RuntimeError("stat refused: 503"), stats=True)
    ws = Workspace({"/data/": (vfs, MountMode.WRITE)}, mode=MountMode.WRITE)
    code, out, err = await _run(ws, f'{line}; echo "s=$?"')
    assert (code, out, err) == (0, "s=1\n", stderr)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line", ["touch /data/new.txt", "umask 077; touch /data/new.txt"]
)
async def test_touch_says_nothing_when_its_new_file_goes_before_its_times(
    line: str,
):
    vfs = _RemovedBeforeTimesRAMVFS()
    ws = Workspace({"/data/": (vfs, MountMode.WRITE)}, mode=MountMode.WRITE)
    assert await _run(ws, f'{line}; echo "s=$?"') == (0, "s=0\n", "")


@pytest.mark.asyncio
async def test_touch_reports_a_file_it_did_not_make_going_before_its_times():
    vfs = _RemovedBeforeTimesRAMVFS()
    vfs._store.files["/f.txt"] = b"hello"
    ws = Workspace({"/data/": (vfs, MountMode.WRITE)}, mode=MountMode.WRITE)
    assert await _run(ws, 'touch /data/new.txt /data/f.txt; echo "s=$?"') == (
        0,
        "s=1\n",
        "touch: cannot touch '/data/f.txt': No such file or directory\n",
    )


GNU_TOUCH_REFUSALS = [
    (
        [
            ("write", "/d/g", "EACCES"),
            ("create", "/d/g", "EACCES"),
        ],
        "mkdir d; touch d/g; echo rc=$?",
        "rc=1\n",
        "touch: cannot touch 'd/g': Permission denied\n",
        0,
    ),
    (
        [
            ("create", "/d/n", "EACCES"),
            ("write", "/d/n", "EACCES"),
        ],
        "mkdir d; touch -c d/n; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        [
            ("stat", "/d/e", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir d d/e; test -e .arm; touch d/e; echo rc=$?",
        "rc=1\n",
        "touch: cannot touch 'd/e': Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_TOUCH_REFUSALS
)
async def test_touch_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim) run as an unprivileged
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
