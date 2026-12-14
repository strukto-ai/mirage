import pytest

from mirage.commands.builtin.generic.readlink import readlink_generic
from mirage.commands.config import Context
from mirage.types import PathSpec
from mirage.utils.key_prefix import mount_key


def _spec(original: str, prefix: str = "") -> PathSpec:
    return PathSpec(
        vfs_path=mount_key(original, prefix),
        virtual=original,
        directory=original,
        resolved=True,
    )


@pytest.mark.asyncio
async def test_readlink_simple():
    out, _ = await readlink_generic([_spec("/a/b")], [], Context())
    assert out == b"/a/b\n"


@pytest.mark.asyncio
async def test_readlink_with_prefix():
    out, _ = await readlink_generic(
        [_spec("/mnt/b", prefix="/mnt")], [], Context()
    )
    assert out == b"/mnt/b\n"


@pytest.mark.asyncio
async def test_readlink_normalize_with_f():
    out, _ = await readlink_generic(
        [_spec("/a/./b")], [], Context(flags={"canonicalize": True})
    )
    assert out == b"/a/b\n"


@pytest.mark.asyncio
async def test_readlink_missing_operand():
    with pytest.raises(ValueError, match="missing operand"):
        await readlink_generic([], [], Context())


def test_readlink_f_with_and_without_a_newline(env):
    env.create_file("f.txt", b"x")
    assert env.run("readlink -f /data/f.txt") == "/data/f.txt\n"
    assert env.run("readlink -n -f /data/f.txt") == "/data/f.txt"


def test_readlink_m(env):
    result = env.run("readlink -m /data/nonexistent/path")
    assert "/data/nonexistent/path" in result or "nonexistent" in result


def test_readlink_e(env):
    env.create_file("f.txt", b"hello")
    result = env.run("readlink -e /data/f.txt")
    assert "f.txt" in result
