import gzip
import gzip as gz

import pytest

from mirage.commands.builtin.generic.zgrep import zgrep_generic
from mirage.io.stream import close_quietly, ensure_stream
from mirage.types import MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "flags,expected",
    [
        ({"count": True}, b"2\n"),
        ({"files_with_matches": True}, b"/f.gz\n"),
        ({"only_matching": True}, b"hello\n"),
    ],
)
async def test_early_close_settles_status_and_closes_the_reader(
    flags, expected
):
    closed = False
    reads = 0
    compressed = gzip.compress(b"hello\n")

    async def read(path):
        nonlocal closed, reads
        try:
            for _ in range(2):
                reads += 1
                yield compressed
        finally:
            closed = True

    body, io = await zgrep_generic(
        [PathSpec.from_str_path("/f.gz")], ["hello"], flags, read=read
    )
    output = ensure_stream(body)
    try:
        assert await anext(output) == expected
    finally:
        await close_quietly(output)
    assert io.exit_code == 0
    assert await io.materialize_stderr() == b""
    assert closed
    assert reads == (2 if flags.get("count") else 1)


@pytest.mark.asyncio
async def test_early_close_keeps_a_trailer_failure_and_its_diagnostic():
    damaged = bytearray(gzip.compress(b"hello\n"))
    damaged[-8] ^= 1

    async def read(path):
        yield bytes(damaged)

    body, io = await zgrep_generic(
        [PathSpec.from_str_path("/f.gz")],
        ["hello"],
        {"count": True},
        read=read,
    )
    output = ensure_stream(body)
    try:
        assert await anext(output) == b"1\n"
    finally:
        await close_quietly(output)
    assert io.exit_code == 2
    assert b"crc error" in await io.materialize_stderr()


def test_zgrep_w(env):
    env.create_file("f.txt", b"hello\nhelloworld\nhello there\n")
    env.run("gzip /data/f.txt")
    result = env.run("zgrep -w hello /data/f.txt.gz")
    assert "helloworld" not in result
    assert "hello" in result


def test_zgrep_i(env):
    env.create_file("f.txt", b"Hello\nworld\n")
    env.run("gzip /data/f.txt")
    result = env.run("zgrep -i hello /data/f.txt.gz")
    assert "Hello" in result


def test_zgrep_c(env):
    env.create_file("f.txt", b"hello\nworld\nhello\n")
    env.run("gzip /data/f.txt")
    result = env.run("zgrep -c hello /data/f.txt.gz")
    assert "2" in result


def test_zgrep_v(env):
    env.create_file("f.txt", b"hello\nworld\n")
    env.run("gzip /data/f.txt")
    result = env.run("zgrep -v hello /data/f.txt.gz")
    assert "world" in result
    assert "hello" not in result


def test_zgrep_n(env):
    env.create_file("f.txt", b"hello\nworld\n")
    env.run("gzip /data/f.txt")
    result = env.run("zgrep -n hello /data/f.txt.gz")
    assert "1:" in result or "1\t" in result


def test_zgrep_l(env):
    env.create_file("f.txt", b"hello\nworld\n")
    env.run("gzip /data/f.txt")
    result = env.run("zgrep -l hello /data/f.txt.gz")
    assert "f.txt" in result


def test_zgrep_e(env):
    compressed = gz.compress(b"hello\nworld\n")
    result = env.run("zgrep -e hello", stdin=compressed)
    assert "hello" in result


def test_zgrep_E(env):
    env.create_file("f.txt", b"foo\nbar\nbaz\n")
    env.run("gzip /data/f.txt")
    result = env.run("zgrep -E 'foo|bar' /data/f.txt.gz")
    assert "foo" in result and "bar" in result


def test_zgrep_F(env):
    env.create_file("f.txt", b"a.b\na*b\n")
    env.run("gzip /data/f.txt")
    result = env.run("zgrep -F 'a.b' /data/f.txt.gz")
    assert "a.b" in result


def test_zgrep_o(env):
    env.create_file("f.txt", b"hello world\n")
    env.run("gzip /data/f.txt")
    result = env.run("zgrep -o hello /data/f.txt.gz")
    assert result.strip() == "hello"


def test_zgrep_m(env):
    env.create_file("f.txt", b"a\na\na\n")
    env.run("gzip /data/f.txt")
    result = env.run("zgrep -m 1 a /data/f.txt.gz")
    assert result.strip().count("a") == 1


def test_zgrep_q(env):
    env.create_file("f.txt", b"hello\n")
    env.run("gzip /data/f.txt")
    result = env.run("zgrep -q hello /data/f.txt.gz")
    assert result.strip() == ""


def test_zgrep_H(env):
    env.create_file("f.txt", b"hello\n")
    env.run("gzip /data/f.txt")
    result = env.run("zgrep -H hello /data/f.txt.gz")
    assert "f.txt" in result


def test_zgrep_h(env):
    env.create_file("f.txt", b"hello\n")
    env.run("gzip /data/f.txt")
    result = env.run("zgrep -h hello /data/f.txt.gz")
    assert "hello" in result


def test_zgrep_reads_a_basic_expression(env):
    """zgrep is grep over decompressed bytes, so + is an ordinary character."""
    env.create_file("f.txt", b"aab\na+b\n")
    env.run("gzip /data/f.txt")
    result = env.run("zgrep 'a+b' /data/f.txt.gz")
    assert "a+b" in result
    assert "aab" not in result


def test_zgrep_E_reads_an_extended_expression(env):
    env.create_file("f.txt", b"aab\na+b\n")
    env.run("gzip /data/f.txt")
    result = env.run("zgrep -E 'a+b' /data/f.txt.gz")
    assert "aab" in result


def test_zgrep_G_asks_for_the_default_dialect(env):
    env.create_file("f.txt", b"aab\na+b\n")
    env.run("gzip /data/f.txt")
    result = env.run("zgrep -G 'a+b' /data/f.txt.gz")
    assert "a+b" in result
    assert "aab" not in result


def test_zgrep_bre_backslash_plus_is_the_operator(env):
    env.create_file("f.txt", b"aab\na+b\n")
    env.run("gzip /data/f.txt")
    result = env.run(r"zgrep 'a\+b' /data/f.txt.gz")
    assert "aab" in result


def test_zgrep_L_prints_the_operand_as_typed(env):
    env.create_file("o.txt", b"foo\n")
    env.run("gzip /data/o.txt")
    assert env.run("zgrep -L hello ./o.txt.gz") == "./o.txt.gz\n"
    assert env.run("zgrep -l foo ./o.txt.gz") == "./o.txt.gz\n"
    assert env.run("zgrep -H foo ./o.txt.gz") == "./o.txt.gz:foo\n"


GNU_ZGREP = [
    (
        "printf 'a\\nb\\n' > f; gzip f; zgrep b f.gz",
        "b\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; gzip f; zgrep -c '' f.gz",
        "2\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; gzip -k f; zgrep -H b f.gz f",
        "f.gz:b\nf:b\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; gzip f; zgrep nope f.gz; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'ab\\n' > f; printf 'ok\\n(\\n[a\\n' > p; : > none; "
        "zgrep -E -e '[' -f p f; zgrep -c -f none f; echo rc=$?; "
        "zgrep -vc '' f; echo rc=$?; zgrep -c -m0 ab f; echo rc=$?; "
        "zgrep -P -e ab -e ab f",
        "rc=1\nrc=1\nrc=1\nab\n",
        "grep: Invalid regular expression\ngrep: p:2: Unmatched ( or \\(\n"
        "grep: p:3: Unmatched [, [^, [:, [., or [=\n",
        0,
    ),
    (
        "zgrep a nope.gz; echo rc=$?",
        "rc=2\n",
        "gzip: nope.gz: No such file or directory\n",
        0,
    ),
    (
        "echo x | gzip > a.gz; echo y > b; zgrep -H -h x a.gz b; zgrep -l -L "
        "x a.gz b; zgrep -L -q x a.gz b; echo $?",
        "x\na.gz\nb\n0\n",
        "",
        0,
    ),
    (
        "echo x | gzip > a.gz; echo y > b; zgrep -L nosuch a.gz b; echo $?; "
        "zgrep -P -G x a.gz b; echo $?",
        "a.gz\nb\n1\n2\n",
        "grep: conflicting matchers specified\ngrep: conflicting matchers "
        "specified\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_ZGREP)
async def test_zgrep_answers_as_gzip_does(line, stdout, stderr, status):
    # Outputs from gzip 1.13 and grep 3.11 (debian:stable-slim), each line in a
    # fresh directory.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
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
