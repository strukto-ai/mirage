import asyncio
import io
import zipfile
from collections.abc import AsyncIterator, Awaitable

import pytest

from mirage.io.types import ByteSource
from mirage.types import MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.fault_ram import FaultRAM


class _Stalled(RAMVFS):
    """A RAM mount whose read of ``stall`` hands out a byte, then waits
    for ever, as a slow store holds a read open."""

    def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> Awaitable[ByteSource] | AsyncIterator[bytes]:
        if path.virtual.endswith("/stall"):
            return _held()
        return super().read(path, offset, size)


async def _held() -> AsyncIterator[bytes]:
    yield b"x"
    await asyncio.Event().wait()


def _names(vfs: RAMVFS) -> list[str]:
    return sorted(vfs.get_state()["files"])


async def _zip(
    line: str, mounts: tuple[str, ...] = ()
) -> tuple[int, bytes, list[str]]:
    vfs = RAMVFS()
    vfs.load_state(
        {"files": {"/w/d/a.txt": b"alpha"}, "dirs": ["/", "/w", "/w/d"]}
    )
    ws = Workspace(
        {"/data/": vfs, **{m: RAMVFS() for m in mounts}}, mode=MountMode.WRITE
    )
    try:
        result = await ws.shell(f"cd /data/w && {line}")
        await result.materialize_stdout()
        archive = vfs.get_state()["files"]["/w/out.zip"]
        with zipfile.ZipFile(io.BytesIO(archive)) as zf:
            names = zf.namelist()
        return result.exit_code, result.stderr or b"", names
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_stops_at_a_nested_mount_and_says_so():
    code, stderr, names = await _zip(
        "mkdir -p d/nested && zip -r out.zip d", mounts=("/data/w/d/nested/",)
    )
    assert code == 0
    assert stderr == (
        b"\tzip warning: d/nested: file is on a different filesystem; "
        b"not dumped\n"
    )
    # The mountpoint stays an entry; only its contents are left out.
    assert names == ["d/", "d/a.txt", "d/nested/"]


@pytest.mark.asyncio
async def test_leaves_the_archive_out_of_itself():
    code, _, names = await _zip("zip -q out.zip d/a.txt && zip -qr out.zip .")
    assert code == 0
    assert names == ["d/a.txt", "d/"]


@pytest.mark.asyncio
async def test_zip_stdout_preserves_binary_members_on_read_only_mounts():
    data = RAMVFS()
    source = RAMVFS()
    payload = b"\0\xffzip\n"
    data.load_state({"files": {"/-": b"dash"}, "dirs": ["/"]})
    source.load_state({"files": {"/file.bin": payload}, "dirs": ["/"]})
    ws = Workspace({"/data": data, "/source": source}, mode=MountMode.READ)
    try:
        direct = await ws.shell("zip -q - /source/file.bin")
        assert direct.exit_code == 0
        assert await direct.materialize_stderr() == b""
        direct_bytes = await direct.materialize_stdout()
        with zipfile.ZipFile(io.BytesIO(direct_bytes)) as zf:
            assert zf.namelist() == ["source/file.bin"]
            assert zf.read("source/file.bin") == payload

        piped = await ws.shell(
            "cd /data && set -o pipefail && zip -q - ./- /source/file.bin | cat"
        )
        assert piped.exit_code == 0
        assert await piped.materialize_stderr() == b""
        piped_bytes = await piped.materialize_stdout()
        with zipfile.ZipFile(io.BytesIO(piped_bytes)) as zf:
            assert zf.namelist() == ["-", "source/file.bin"]
            assert zf.read("-") == b"dash"
            assert zf.read("source/file.bin") == payload

        assert (await ws.shell("test ! -e /-")).exit_code == 0
        assert data.get_state()["files"] == {"/-": b"dash"}
        assert source.get_state()["files"] == {"/file.bin": payload}
    finally:
        await ws.close()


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
            "zip -q out.zip d/a d/b; zip -q -d out.zip d/a; echo rc=$?;"
            " unzip -Z1 out.zip",
            (0, b"rc=0\nd/b\n", b""),
            id="delete",
        ),
        pytest.param(
            "zip -qj out.zip d/a; unzip -Z1 out.zip",
            (0, b"a\n", b""),
            id="junk_paths",
        ),
        pytest.param(
            "zip -q out.zip d/a d/b -x d/b; unzip -Z1 out.zip; rm out.z"
            "ip; zip -q out.zip d/a d/b -i 'd/b'; unzip -Z1 out.zip",
            (0, b"d/a\nd/b\n", b""),
            id="exclude_and_include",
        ),
        pytest.param(
            "printf 'd/a\\n' | zip -q -@ out.zip; unzip -Z1 out.zip",
            (0, b"d/a\n", b""),
            id="names_from_stdin",
        ),
        pytest.param(
            "zip -qm out.zip d/a; echo rc=$?; ls d",
            (0, b"rc=0\nb\n", b""),
            id="move",
        ),
        pytest.param(
            "zip -qrD out.zip d; unzip -Z1 out.zip | sort",
            (0, b"d/a\nd/b\n", b""),
            id="no_directory_entries",
        ),
        pytest.param(
            "mkdir c; echo c > c/n; ln -s nowhere c/gone; ln -s ../c d/c;"
            " ln -s ../d c/back; cd d; mkdir e; ln -s ../../c e/l;"
            " zip -r ../o.zip . 2>&1; unzip -p ../o.zip e/l/n",
            (
                0,
                b"\tzip warning: name not matched: c/back\n"
                b"\tzip warning: name not matched: c/gone\n"
                b"\tzip warning: name not matched: e/l/back\n"
                b"\tzip warning: name not matched: e/l/gone\n"
                b"  adding: a (stored 0%)\n"
                b"  adding: b (stored 0%)\n"
                b"  adding: c/ (stored 0%)\n"
                b"  adding: c/n (stored 0%)\n"
                b"  adding: e/ (stored 0%)\n"
                b"  adding: e/l/ (stored 0%)\n"
                b"  adding: e/l/n (stored 0%)\n"
                b"c\n",
                b"",
            ),
            id="links_in_a_linked_folder",
        ),
        pytest.param(
            "zip -q - missing",
            (12, b"", b"\nzip error: Nothing to do! (-)\n"),
            id="stdout_missing_member",
        ),
        pytest.param(
            "zip -qd - a",
            (
                16,
                b"",
                b"\nzip error: Invalid command arguments (can't use "
                b"-d, -f, -u, -U, or -g on stdout\n)\n",
            ),
            id="stdout_cannot_delete",
        ),
    ],
)
@pytest.mark.asyncio
async def test_zip_options_behave_as_pinned(
    line: str, expected: tuple[int, bytes, bytes]
) -> None:
    assert await _shell(line) == expected


async def _mounted(line: str) -> tuple[int, bytes, bytes]:
    ws = Workspace(
        {"/data": RAMVFS(), "/m": RAMVFS()},
        mode=MountMode.WRITE,
    )
    try:
        r = await ws.shell(line)
        return (
            r.exit_code,
            await r.materialize_stdout(),
            await r.materialize_stderr(),
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_mount_root_named_on_stdin_is_refused_like_an_operand():
    line = "cd /data; echo /m | zip -q -@ o.zip; echo rc=$?"
    assert await _mounted(line) == (
        0,
        b"rc=1\n",
        b"zip: cannot read '/m': Device or resource busy\n",
    )


@pytest.mark.asyncio
async def test_a_member_named_like_a_mount_root_can_be_deleted():
    line = (
        "cd /data; echo x > m; zip -q a.zip m; cd /; "
        "zip -q -d /data/a.zip m; echo rc=$?"
    )
    assert (await _mounted(line))[1] == b"rc=0\n"


@pytest.mark.asyncio
async def test_names_on_stdin_reach_a_zip_across_mounts():
    line = (
        "cd /data; echo a > f; echo b > /m/g; "
        "echo f | zip -q -@ /data/o.zip /m/g; unzip -Z1 /data/o.zip | sort"
    )
    assert (await _mounted(line))[1] == b"f\nm/g\n"


@pytest.mark.asyncio
async def test_a_d_inside_a_temp_path_does_not_lift_the_root_refusal():
    line = "zip -r -bd /data/o.zip /m; echo rc=$?"
    assert await _mounted(line) == (
        0,
        b"rc=1\n",
        b"zip: cannot read '/m': Device or resource busy\n",
    )


def test_zip_j(env):
    env.create_file("sub/a.txt", b"hello")
    env.run("zip -j /data/out.zip /data/sub/a.txt")
    result = env.run("unzip -l /data/out.zip")
    assert "a.txt" in result
    assert "sub" not in result.replace("a.txt", "")


def test_zip_q(env):
    env.create_file("a.txt", b"hello")
    result = env.run("zip -q /data/out.zip /data/a.txt")
    assert result.strip() == ""


def test_zip_r(env):
    env.create_file("sub/a.txt", b"hello")
    env.run("zip -r /data/out.zip /data/sub/a.txt")
    result = env.run("unzip -l /data/out.zip")
    assert "a.txt" in result


GNU_ZIP_REFUSALS = [
    (
        [
            ("read", "/f", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "printf a > f; "
        "zip a.zip f; "
        "test -e .arm; "
        "zip a.zip f; "
        "echo rc=$?; "
        "unzip -p a.zip",
        "  adding: f (stored 0%)\n"
        "updating: f\n"
        "\tzip warning: could not open for reading: f\n"
        "\tzip warning: will just copy entry over: f\n"
        "rc=18\n"
        "a",
        "f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/g", "EACCES"),
            ("read", "/h", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "printf a > f; "
        "printf b > g; "
        "printf c > h; "
        "test -e .arm; "
        "zip a.zip f g h; "
        "echo rc=$?; "
        "unzip -Z1 a.zip",
        "  adding: f (stored 0%)\n"
        "  adding: g\n"
        "\tzip warning: could not open for reading: g\n"
        "  adding: h\n"
        "\tzip warning: could not open for reading: h\n"
        "\n"
        "zip warning: Not all files were readable\n"
        "  files/entries read:  1 (1 bytes)  skipped:  2 (2 bytes)\n"
        "rc=18\n"
        "f\n",
        "zip warning: Permission denied\nzip warning: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/g", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "head -c 100000 /dev/zero > f; "
        "head -c 5000 /dev/zero > g; "
        "test -e .arm; "
        "zip a.zip f g | tail -2; "
        "echo rc=$?",
        "zip warning: Not all files were readable\n"
        "  files/entries read:  1 (97K bytes)  skipped:  1 (4.8K bytes)\n"
        "rc=0\n",
        "zip warning: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/g", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "head -c 1023 /dev/zero > f; "
        "head -c 1024 /dev/zero > g; "
        "test -e .arm; "
        "zip a.zip f g | tail -2; "
        "echo rc=$?",
        "zip warning: Not all files were readable\n"
        "  files/entries read:  1 (0.9K bytes)  skipped:  1 (1.0K bytes)\n"
        "rc=0\n",
        "zip warning: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/g", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "head -c 10240 /dev/zero > f; "
        "head -c 1048576 /dev/zero > g; "
        "test -e .arm; "
        "zip a.zip f g | tail -2; "
        "echo rc=$?",
        "zip warning: Not all files were readable\n"
        "  files/entries read:  1 (10K bytes)  skipped:  1 (1.0M bytes)\n"
        "rc=0\n",
        "zip warning: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/g", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "head -c 12345678 /dev/zero > f; "
        ": > g; "
        "test -e .arm; "
        "zip a.zip f g | tail -2; "
        "echo rc=$?",
        "zip warning: Not all files were readable\n"
        "  files/entries read:  1 (11M bytes)  skipped:  1 (0 bytes)\n"
        "rc=0\n",
        "zip warning: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/g", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "head -c 2000000 /dev/zero > f; "
        "head -c 1500 /dev/zero > g; "
        "test -e .arm; "
        "zip a.zip f g | tail -2; "
        "echo rc=$?",
        "zip warning: Not all files were readable\n"
        "  files/entries read:  1 (1.9M bytes)  skipped:  1 (1.4K bytes)\n"
        "rc=0\n",
        "zip warning: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/g", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "head -c 999 /dev/zero > f; "
        "head -c 1000 /dev/zero > g; "
        "test -e .arm; "
        "zip a.zip f g | tail -2; "
        "echo rc=$?",
        "zip warning: Not all files were readable\n"
        "  files/entries read:  1 (999 bytes)  skipped:  1 (0.9K bytes)\n"
        "rc=0\n",
        "zip warning: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/g", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "printf a > f; "
        "printf b > g; "
        "test -e .arm; "
        "zip -m a.zip f g; "
        "echo rc=$?; "
        "ls",
        "  adding: f (stored 0%)\n"
        "  adding: g\n"
        "\tzip warning: could not open for reading: g\n"
        "\n"
        "zip warning: Not all files were readable\n"
        "  files/entries read:  1 (1 bytes)  skipped:  1 (1 bytes)\n"
        "rc=18\n"
        "a.zip\n"
        "g\n",
        "zip warning: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/g", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "printf a > f; "
        "printf b > g; "
        "test -e .arm; "
        "zip -q a.zip f g; "
        "echo rc=$?; "
        "unzip -Z1 a.zip",
        "rc=18\nf\n",
        "zip warning: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/g", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "printf a > f; "
        "printf b > g; "
        "test -e .arm; "
        "zip -v a.zip f g; "
        "echo rc=$?",
        "  adding: f\t(in=1) (out=1) (stored 0%)\n"
        "  adding: g\n"
        "\tzip warning: could not open for reading: g\n"
        "\n"
        "zip warning: Not all files were readable\n"
        "  files/entries read:  1 (1 bytes)  skipped:  1 (1 bytes)\n"
        "total bytes=1, compressed=1 -> 0% savings\n"
        "rc=18\n",
        "zip warning: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/g", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "printf a > f; "
        "printf b > g; "
        "test -e .arm; "
        "zip a.zip f g 2>&1; "
        "echo rc=$?",
        "  adding: f (stored 0%)\n"
        "  adding: g\n"
        "zip warning: Permission denied\n"
        "\tzip warning: could not open for reading: g\n"
        "\n"
        "zip warning: Not all files were readable\n"
        "  files/entries read:  1 (1 bytes)  skipped:  1 (1 bytes)\n"
        "rc=18\n",
        "",
        0,
    ),
    (
        [
            ("read", "/g", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "printf a > f; "
        "printf b > g; "
        "test -e .arm; "
        "zip a.zip f g; "
        "echo rc=$?; "
        "unzip -Z1 a.zip",
        "  adding: f (stored 0%)\n"
        "  adding: g\n"
        "\tzip warning: could not open for reading: g\n"
        "\n"
        "zip warning: Not all files were readable\n"
        "  files/entries read:  1 (1 bytes)  skipped:  1 (1 bytes)\n"
        "rc=18\n"
        "f\n",
        "zip warning: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/g", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "printf a > f; "
        "printf b > g; "
        "test -e .arm; "
        "zip a.zip g f; "
        "echo rc=$?; "
        "unzip -Z1 a.zip",
        "  adding: g\n"
        "\tzip warning: could not open for reading: g\n"
        "  adding: f (stored 0%)\n"
        "\n"
        "zip warning: Not all files were readable\n"
        "  files/entries read:  1 (1 bytes)  skipped:  1 (1 bytes)\n"
        "rc=18\n"
        "f\n",
        "zip warning: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/g", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "printf a > f; "
        "zip a.zip f; "
        "printf b > g; "
        "test -e .arm; "
        "zip a.zip g; "
        "echo rc=$?; "
        "unzip -Z1 a.zip",
        "  adding: f (stored 0%)\n"
        "  adding: g\n"
        "\tzip warning: could not open for reading: g\n"
        "\n"
        "zip warning: Not all files were readable\n"
        "  files/entries read:  0 (0 bytes)  skipped:  1 (1 bytes)\n"
        "rc=18\n"
        "f\n",
        "zip warning: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/g", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "printf b > g; test -e .arm; zip a.zip g; echo rc=$?; ls",
        "  adding: g\n"
        "\tzip warning: could not open for reading: g\n"
        "\n"
        "zip warning: Not all files were readable\n"
        "  files/entries read:  0 (0 bytes)  skipped:  1 (1 bytes)\n"
        "\tzip warning: zip file empty\n"
        "rc=18\n"
        "a.zip\n"
        "g\n",
        "zip warning: Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_ZIP_REFUSALS
)
async def test_zip_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from Info-ZIP Zip 3.0 and UnZip 6.00 (debian:stable-slim) run
    # as an unprivileged user, each line in a fresh directory after a chmod
    # that makes its refusals; here the mount refuses the same calls
    # instead.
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


@pytest.mark.asyncio
async def test_a_zip_cancelled_partway_leaves_no_temporary_file() -> None:
    vfs = _Stalled()
    vfs.load_state(
        {"files": {"/a": b"alpha", "/stall": b"slow"}, "dirs": ["/"]}
    )
    ws = Workspace({"/data/": vfs}, mode=MountMode.WRITE)
    try:
        run = asyncio.create_task(
            ws.shell("zip -q /data/z.zip /data/a /data/stall")
        )
        async with asyncio.timeout(10):
            while len(_names(vfs)) < 3:
                await asyncio.sleep(0.01)
        assert _names(vfs)[2].startswith("/zi")
        run.cancel()
        with pytest.raises(asyncio.CancelledError):
            await run
        assert _names(vfs) == ["/a", "/stall"]
    finally:
        await ws.close()
