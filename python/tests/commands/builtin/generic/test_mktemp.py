import pytest

from mirage.commands.builtin.generic.mktemp import mktemp_generic
from mirage.commands.config import Context
from mirage.types import PathSpec
from mirage.utils.ids import SeededIdSource

DATA = Context(cwd=PathSpec.from_str_path("/data"))


@pytest.mark.asyncio
async def test_mktemp_makes_only_the_fallback_tmp():
    # A workspace root starts with no /tmp, so the fallback directory is
    # made on first use, and only when nothing named another one.
    made: list[str] = []
    files: set[str] = set()

    async def mkdir_fn(path):
        made.append(path.virtual)

    async def write_bytes_fn(path, data):
        if "/tmp" not in made:
            raise FileNotFoundError(path.virtual)
        files.add(path.virtual)

    out, io = await mktemp_generic([], [], Context(), mkdir_fn, write_bytes_fn)
    assert io.exit_code == 0
    assert made == ["/tmp"]
    assert files == {out.decode().rstrip("\n")}


@pytest.mark.asyncio
async def test_mktemp_draws_again_when_a_name_is_taken():
    # GNU creates exclusively and tries another name, so a taken name is
    # never written over.
    probed: list[str] = []
    written: list[str] = []

    async def exists_fn(path):
        probed.append(path.virtual)
        return len(probed) == 1

    async def mkdir_fn(path):
        raise AssertionError("a file create makes no directory")

    async def write_bytes_fn(path, data):
        written.append(path.virtual)

    out, io = await mktemp_generic(
        [], ["x.XXX"], DATA, mkdir_fn, write_bytes_fn, exists_fn
    )
    assert io.exit_code == 0
    assert len(probed) == 2 and probed[0] != probed[1]
    assert written == [probed[1]]
    assert out == (probed[1][len("/data/") :] + "\n").encode()


@pytest.mark.asyncio
async def test_mktemp_gives_up_when_every_name_is_taken():
    written: list[str] = []

    async def exists_fn(path):
        return True

    async def write_bytes_fn(path, data):
        written.append(path.virtual)

    out, io = await mktemp_generic(
        [], ["x.XXX"], DATA, write_bytes_fn, write_bytes_fn, exists_fn
    )
    assert (out, io.exit_code, written) == (None, 1, [])
    assert io.stderr == (
        b"mktemp: failed to create file via template 'x.XXX': File exists\n"
    )


async def _refuse_create(path, *_):
    raise AssertionError("mktemp created a file it should not have")


async def _always_taken(path):
    return True


@pytest.mark.asyncio
async def test_mktemp_draws_its_name_from_the_id_source():
    # Pinned by mktemp.test.ts too: one seed names the same file on both
    # hosts.
    for _ in range(2):
        out, io = await mktemp_generic(
            [],
            ["x.XXXXXX"],
            Context(flags={"dry_run": True}, ids=SeededIdSource(5)),
            _refuse_create,
            _refuse_create,
        )
        assert io.exit_code == 0
        assert out == b"x.MNjKYk\n"


@pytest.mark.asyncio
async def test_mktemp_draws_one_name_per_attempt():
    # Pinned by mktemp.test.ts too: a create that gives up draws as many
    # names as it probed, so the draw after it is the same on both hosts.
    ids = SeededIdSource(5)
    out, io = await mktemp_generic(
        [],
        ["x.XXX"],
        Context(ids=ids),
        _refuse_create,
        _refuse_create,
        _always_taken,
    )
    assert (out, io.exit_code) == (None, 1)
    assert ids.random_u32() == 1664735368


def test_mktemp_t(env):
    result = env.run("mktemp -t foo.XXXXXX")
    assert "/tmp/" in result


def test_mktemp_d(env):
    if env.resource_type == "disk":
        pytest.skip("mktemp -d requires parent dirs on disk")
    result = env.run("mktemp -d")
    assert "/tmp/" in result


def test_mktemp_p(env):
    result = env.run("mktemp -p /data")
    assert "/data/" in result
