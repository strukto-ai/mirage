import pytest

from mirage.commands.builtin.generic.file import file_generic
from mirage.commands.config import Context
from mirage.types import ContentType, FileStat, FileType, PathSpec


def _spec(path: str) -> PathSpec:
    return PathSpec(virtual=path, directory=path, vfs_path=path.strip("/"))


def _make_backend(files: dict[str, tuple[bytes, ContentType]], dirs: set[str]):
    async def stat_fn(p: PathSpec) -> FileStat:
        if p.virtual in dirs:
            return FileStat(name=p.virtual, type=FileType.DIRECTORY, size=0)
        if p.virtual in files:
            data, ftype = files[p.virtual]
            return FileStat(
                name=p.virtual,
                type=FileType.FILE,
                content=ftype,
                size=len(data),
            )
        raise FileNotFoundError(p.virtual)

    async def stream(p: PathSpec):
        yield files[p.virtual][0]

    return stat_fn, stream


@pytest.mark.asyncio
async def test_file_missing_operand_reports_and_exits_1():
    stat_fn, stream = _make_backend({}, set())
    out, io = await file_generic([], [], Context(), stream, stat_fn)
    assert out is None
    assert io.exit_code == 1
    assert io.stderr == b"file: missing operand\n"


async def _text_stat(path):
    return FileStat(
        name="x", size=1, type=FileType.FILE, content=ContentType.TEXT
    )


async def _big_stat(path):
    return FileStat(name="x", size=10**6, type=FileType.FILE)


async def _refused(path):
    raise OSError("denied")
    yield b""


async def _unstreamed(path):
    raise AssertionError("streamed")
    yield b""


@pytest.mark.asyncio
async def test_file_read_error_logs_and_falls_back():
    out, _ = await file_generic(
        [_spec("x")], [], Context(), _refused, _text_stat
    )
    assert b"x:" in out


@pytest.mark.asyncio
async def test_file_reads_only_the_first_bytes():
    pulled: list[int] = []

    async def stream(path):
        for n in range(1000):
            pulled.append(n)
            yield b"%PDF-1.4\n" if n == 0 else b"x" * 1000

    out, _ = await file_generic(
        [_spec("/x")], [], Context(), stream, _big_stat
    )
    assert out == b"/x: application/pdf\n"
    assert len(pulled) == 2


@pytest.mark.asyncio
async def test_file_asks_a_ranged_read_for_the_header():
    asked: list[tuple[int, int]] = []

    async def read_range(path, *, offset, size):
        asked.append((offset, size))
        yield b"\x89PNG\r\n\x1a\n"

    out, _ = await file_generic(
        [_spec("/x")], [], Context(), _unstreamed, _big_stat, read_range
    )
    assert out == b"/x: image/png\n"
    assert asked == [(0, 512)]


def test_file_b(env):
    env.create_file("f.txt", b"hello world\n")
    result = env.run("file -b /data/f.txt")
    assert ":" not in result.strip()


def test_file_i(env):
    env.create_file("f.txt", b"hello world\n")
    result = env.run("file -i /data/f.txt")
    assert "text/" in result or "application/" in result
