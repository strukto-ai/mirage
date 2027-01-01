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

import hashlib

import pytest

from mirage.commands.builtin.generic.checksum import (
    ChecksumFlags,
    checksum_generic,
    parse_cksum,
    parse_sum,
)
from mirage.commands.types import Context
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.io.types import materialize
from mirage.rs.errors import StreamRefusal
from mirage.rs.stream import OpenStream
from mirage.types import FileStat, FileType, MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace

_DIGEST = hashlib.md5(b"abc").hexdigest()


def _spec(path: str) -> PathSpec:
    return PathSpec(
        virtual=path, directory=path, vfs_path=path.lstrip("/"), raw_path=path
    )


def _fs(files: dict[str, str]):
    async def read_stream(p: PathSpec):
        assert isinstance(p, PathSpec)
        if p.virtual not in files:
            raise FileNotFoundError(p.virtual)
        yield files[p.virtual].encode()

    return read_stream


async def _a_file(p: PathSpec) -> FileStat:
    return FileStat(name=p.virtual, type=FileType.FILE)


async def _checksum(paths, stream, stored=None, **flags):
    return await checksum_generic(
        ChecksumFlags(**flags),
        paths,
        Context(),
        _a_file,
        stream,
        stored=stored,
    )


async def _run_check(
    files: dict[str, str], paths: list[str] | None = None, **flags: bool
) -> tuple[str, str, int]:
    out, io = await _checksum(
        [_spec(p) for p in (paths or ["/sums.txt"])],
        _fs(files),
        check=True,
        **flags,
    )
    stdout = out.decode() if isinstance(out, bytes) else ""
    stderr = io.stderr.decode() if io.stderr else ""
    return stdout, stderr, io.exit_code


# GNU coreutils 9.7, pinned on debian:stable-slim: the per-file strerror
# lines and the WARNING block are stderr, FAILED lines are stdout, and
# --status silences everything except the strerror lines.


_MISSING_ONE = {
    "/sums.txt": f"{_DIGEST}  /ok.txt\n{_DIGEST}  /miss.txt\n",
    "/ok.txt": "abc",
}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("flags", "expected"),
    [
        (
            {},
            (
                "/ok.txt: OK\n/miss.txt: FAILED open or read\n",
                "md5sum: /miss.txt: No such file or directory\n"
                "md5sum: WARNING: 1 listed file could not be read\n",
                1,
            ),
        ),
        (
            {"status": True},
            ("", "md5sum: /miss.txt: No such file or directory\n", 1),
        ),
    ],
)
async def test_check_reports_a_missing_recorded_file(flags, expected):
    assert await _run_check(_MISSING_ONE, **flags) == expected


@pytest.mark.asyncio
async def test_a_list_line_too_long_to_hold_is_that_lists_read_error(
    monkeypatch,
):
    # The digest engine refuses a list line past its cap. Out of memory,
    # md5sum says the list's read error, prints none of its summaries and
    # goes on to the next list (pinned, coreutils 9.7).
    feed = OpenStream.feed

    def refusing(self: OpenStream, chunk: bytes) -> bytes:
        if chunk == b"long":
            raise StreamRefusal("read error", b"")
        return feed(self, chunk)

    monkeypatch.setattr(OpenStream, "feed", refusing)
    files = {**_MISSING_ONE, "/sums.txt": f"{_DIGEST}  /ok.txt\n"}
    files["/long.txt"] = "long"
    paths = ["/sums.txt", "/long.txt", "/sums.txt"]
    assert await _run_check(files, paths=paths) == (
        "/ok.txt: OK\n/ok.txt: OK\n",
        "md5sum: /long.txt: read error\n",
        1,
    )


@pytest.mark.asyncio
async def test_non_fs_read_failure_propagates():
    async def stream(p: PathSpec):
        if p.virtual == "/f.txt":
            raise RuntimeError("S3 GET f failed: 403 Forbidden")
        yield b"5aabc000000000000000000000000000  /f.txt\n"

    with pytest.raises(RuntimeError, match="403 Forbidden"):
        await _checksum([_spec("/sums.txt")], stream, check=True)


@pytest.mark.asyncio
async def test_a_stored_digest_stands_in_for_the_read():
    reads: list[str] = []
    asked: list[tuple[str, str]] = []

    async def read_stream(p: PathSpec):
        reads.append(p.virtual)
        yield b"abc"

    async def stored(p: PathSpec, algorithm: str) -> str | None:
        asked.append((p.virtual, algorithm))
        return "f" * 32 if p.virtual == "/a" else None

    out, io = await _checksum([_spec("/a"), _spec("/b")], read_stream, stored)
    got = b"".join([chunk async for chunk in out])
    assert got == f"{'f' * 32}  /a\n{_DIGEST}  /b\n".encode()
    assert asked == [("/a", "md5"), ("/b", "md5")]
    assert reads == ["/b"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("parsed", "asked"),
    [
        (parse_cksum({"algorithm": "sha1"}), [("/b", "sha1")]),
        (
            parse_cksum({"algorithm": "blake2b", "length": "256"}),
            [("/b", "blake2b-256")],
        ),
        (parse_cksum({}), []),
        (parse_cksum({"algorithm": "crc32b"}), []),
        (parse_cksum({"algorithm": "sm3"}), []),
        (parse_cksum({"algorithm": "md5", "base64": True}), []),
        (parse_sum({}), []),
    ],
)
async def test_only_a_hex_digest_the_checksum_op_names_asks_the_mount(
    parsed, asked
):
    # The checksum op answers MD5, the SHA family and BLAKE2b in hex; a
    # mount that answered any other name would print its string where a
    # CRC and size or another encoding belongs.
    seen: list[tuple[str, str]] = []

    async def stored(p: PathSpec, algorithm: str) -> str | None:
        seen.append((p.virtual, algorithm))
        return None

    assert isinstance(parsed, ChecksumFlags)
    out, io = await checksum_generic(
        parsed,
        [_spec("/b")],
        Context(),
        _a_file,
        _fs({"/b": "abc"}),
        stored=stored,
    )
    assert out is not None
    await materialize(out)
    assert (seen, io.exit_code) == (asked, 0)


async def _never_stored(p: PathSpec, algorithm: str) -> str | None:
    raise AssertionError("asked a stored digest under -c")


async def _stored_but_b(p: PathSpec, algorithm: str) -> str | None:
    if p.virtual == "/b":
        raise FileNotFoundError(2, "No such file or directory", "/b")
    return "f" * 32


@pytest.mark.asyncio
async def test_check_reads_the_bytes_and_asks_no_stored_digest():
    read_stream = _fs({"/list": f"{_DIGEST}  /f\n", "/f": "abc"})
    out, io = await _checksum(
        [_spec("/list")], read_stream, _never_stored, check=True
    )
    assert (out, io.exit_code) == (b"/f: OK\n", 0)


@pytest.mark.asyncio
async def test_a_failed_stored_digest_is_reported_and_the_rest_hash():
    out, io = await _checksum(
        [_spec("/a"), _spec("/b"), _spec("/c")], _fs({}), _stored_but_b
    )
    got = b"".join([chunk async for chunk in out])
    assert got == f"{'f' * 32}  /a\n{'f' * 32}  /c\n".encode()
    assert io.exit_code == 1
    assert io.stderr == b"md5sum: /b: No such file or directory\n"


@pytest.mark.asyncio
async def test_check_list_larger_than_the_memory_budget_is_streamed():
    chunk = b" " * 16383 + b"\n"

    async def stream(path):
        if path.virtual == "/f":
            yield b"x"
            return
        for _ in range(2176):
            yield chunk
        yield b"2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881  /f\n"

    async def run():
        out, io = await _checksum(
            [PathSpec.from_str_path("/sums")],
            stream,
            algorithm="sha256",
            check=True,
        )
        assert await materialize(out) == b"/f: OK\n"
        assert io.exit_code == 0

    await run_with_memory(MemoryBudget(32 << 20, lambda: 0), run())


CHECKSUMS = [
    ("md5sum", hashlib.md5),
    ("sha1sum", hashlib.sha1),
    ("sha256sum", hashlib.sha256),
    ("sha384sum", hashlib.sha384),
    ("sha512sum", hashlib.sha512),
]


@pytest.mark.parametrize("cmd,factory", CHECKSUMS)
def test_checksum_digest_matches_hashlib(env, cmd, factory):
    payload = b"hello\nworld\n"
    env.create_file("f.txt", payload)
    out = env.run(f"{cmd} /data/f.txt")
    expected = factory(payload).hexdigest()
    assert out == f"{expected}  /data/f.txt\n"


@pytest.mark.parametrize("cmd,factory", CHECKSUMS)
def test_checksum_stdin(env, cmd, factory):
    payload = b"piped bytes\n"
    out = env.run(cmd, stdin=payload)
    expected = factory(payload).hexdigest()
    assert out == f"{expected}  -\n"


@pytest.mark.parametrize("cmd,factory", CHECKSUMS)
def test_checksum_check_roundtrip(env, cmd, factory):
    env.create_file("f.txt", b"hello\n")
    sums = env.run(f"{cmd} /data/f.txt")
    env.create_file("sums.txt", sums.encode())
    result = env.run(f"{cmd} -c /data/sums.txt")
    assert result == "/data/f.txt: OK\n"


@pytest.mark.parametrize("cmd,factory", CHECKSUMS)
def test_checksum_multiple_operands(env, cmd, factory):
    env.create_file("a.txt", b"aaa\n")
    env.create_file("b.txt", b"bbb\n")
    out = env.run(f"{cmd} /data/a.txt /data/b.txt")
    exp_a = factory(b"aaa\n").hexdigest()
    exp_b = factory(b"bbb\n").hexdigest()
    assert out == f"{exp_a}  /data/a.txt\n{exp_b}  /data/b.txt\n"


def test_sha256sum_c(env):
    env.create_file("f.txt", b"hello\n")
    checksums = env.run("sha256sum /data/f.txt")
    env.create_file("sums.txt", checksums.encode())
    result = env.run("sha256sum -c /data/sums.txt")
    assert "OK" in result


def test_sha256sum_tag_and_zero(env):
    assert env.run("sha256sum --tag", stdin=b"abc").startswith("SHA256 (-) = ")
    assert env.run("sha256sum -b -z", stdin=b"abc").endswith(" *-\0")


GNU_CHECKSUM = [
    (
        "printf a > f; sha512sum f | cut -c1-20",
        "1f40fc92da2416947509\n",
        "",
        0,
    ),
    (
        "printf a > f; md5sum f > s; md5sum -c s",
        "f: OK\n",
        "",
        0,
    ),
    (
        "printf a > f; md5sum f > s; printf b > f; md5sum -c s; echo rc=$?",
        "f: FAILED\nrc=1\n",
        "md5sum: WARNING: 1 computed checksum did NOT match\n",
        0,
    ),
    (
        "printf a > f; sha256sum --tag f",
        "SHA256 (f) = "
        "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb\n",
        "",
        0,
    ),
    (
        "printf a > f; md5sum f nope; echo rc=$?",
        "0cc175b9c0f1b6a831c399e269772661  f\nrc=1\n",
        "md5sum: nope: No such file or directory\n",
        0,
    ),
    (
        "printf a > f; md5sum f > s; md5sum --quiet -c s; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "md5sum f > s; "
        "printf b > f; "
        "md5sum --status -c s; "
        "echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf a > f; b2sum f | cut -c1-20",
        "333fcb4ee1aa7c115355\n",
        "",
        0,
    ),
    (
        "printf a > f; md5sum f",
        "0cc175b9c0f1b6a831c399e269772661  f\n",
        "",
        0,
    ),
    (
        "printf a > f; sha1sum f",
        "86f7e437faa5a7fce15d1ddcb9eaeaea377667b8  f\n",
        "",
        0,
    ),
    (
        "printf a > f; sha256sum f",
        "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb  f\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; md5sum f; sha1sum f; sha256sum f",
        "900150983cd24fb0d6963f7d28e17f72  f\n"
        "a9993e364706816aba3e25717850c26c9cd0d89d  f\n"
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  f\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; md5sum --tag f",
        "MD5 (f) = 900150983cd24fb0d6963f7d28e17f72\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; md5sum -z f | od -c | tail -2 | head -1",
        "0000040           f  \\0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; md5sum f > s; md5sum -c s",
        "f: OK\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; "
        "md5sum f > s; "
        "printf 'x' > f; "
        "md5sum -c s; "
        "echo rc=$?",
        "f: FAILED\nrc=1\n",
        "md5sum: WARNING: 1 computed checksum did NOT match\n",
        0,
    ),
    (
        "printf 'abc' > f; md5sum f > s; rm f; md5sum -c s; echo rc=$?",
        "f: FAILED open or read\nrc=1\n",
        "md5sum: f: No such file or directory\n"
        "md5sum: WARNING: 1 listed file could not be read\n",
        0,
    ),
    (
        "printf 'abc' > f; "
        "md5sum f > s; "
        "rm f; "
        "md5sum -c --ignore-missing s; "
        "echo rc=$?",
        "rc=1\n",
        "md5sum: s: no file was verified\n",
        0,
    ),
    (
        "printf 'abc' > f; md5sum f > s; md5sum -c --quiet s; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; md5sum f > s; md5sum -c --status s; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'garbage\\n' > s; md5sum -c s; echo rc=$?",
        "rc=1\n",
        "md5sum: s: no properly formatted checksum lines found\n",
        0,
    ),
    (
        "printf 'garbage\\n' > s; md5sum -c --warn s; echo rc=$?",
        "rc=1\n",
        "md5sum: s: 1: improperly formatted MD5 checksum line\n"
        "md5sum: s: no properly formatted checksum lines found\n",
        0,
    ),
    (
        "printf 'garbage\\n' > s; md5sum -c --strict s; echo rc=$?",
        "rc=1\n",
        "md5sum: s: no properly formatted checksum lines found\n",
        0,
    ),
    (
        "printf 'abc' > f; md5sum --tag f > s; md5sum -c s",
        "f: OK\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; sha512sum f | cut -c1-20",
        "ddaf35a193617abacc41\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; sha224sum f",
        "23097d223405d8228642a477bda255b32aadbce4bda0b3f7e36c9da7  f\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; sha384sum f | cut -c1-20",
        "cb00753f45a35e8bb5a0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; b2sum f | cut -c1-20",
        "ba80a53f981c4d0d6a27\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; b2sum -l 128 f",
        "cf4ab791c62b8d2b2109c90275287816  f\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; md5sum - < f",
        "900150983cd24fb0d6963f7d28e17f72  -\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; md5sum nope f; echo rc=$?",
        "900150983cd24fb0d6963f7d28e17f72  f\nrc=1\n",
        "md5sum: nope: No such file or directory\n",
        0,
    ),
    (
        "mkdir d; md5sum d; echo rc=$?",
        "rc=1\n",
        "md5sum: d: Is a directory\n",
        0,
    ),
    (
        "printf 'abc' > f; md5sum -b f",
        "900150983cd24fb0d6963f7d28e17f72 *f\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; md5sum -t f",
        "900150983cd24fb0d6963f7d28e17f72  f\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; md5sum --tag -z f | od -c | tail -2 | head -1",
        "0000040   7   d   2   8   e   1   7   f   7   2  \\0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > f; md5sum -c f; echo rc=$?",
        "rc=1\n",
        "md5sum: f: no properly formatted checksum lines found\n",
        0,
    ),
    # cksum and sum, and the names a digest line escapes, pinned the
    # same way.
    (
        "printf 'abc' > a; printf 'hello\\n' > b; : > e; cksum a b e",
        "1219131554 3 a\n3015617425 6 b\n4294967295 0 e\n",
        "",
        0,
    ),
    (
        "printf 'abc' | cksum",
        "1219131554 3\n",
        "",
        0,
    ),
    (
        "printf 'abc' | cksum -",
        "1219131554 3 -\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum a - < a",
        "1219131554 3 a\n1219131554 3 -\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a crc a",
        "1219131554 3 a\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a crc32b a; printf '' | cksum -a crc32b",
        "891568578 3 a\n0 0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; printf 'hello\\n' > b; cksum -a bsd a b; cksum -a bsd a; "
        "printf abc | cksum -a bsd",
        "16556     1 a\n36979     1 b\n16556     1 a\n16556     1\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; printf 'hello\\n' > b; cksum -a sysv a b; cksum -a sysv a; "
        "printf abc | cksum -a sysv",
        "294 1 a\n542 1 b\n294 1 a\n294 1\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a md5 a; cksum -a sha1 a; cksum -a sha224 a; cksum "
        "-a sha256 a",
        "MD5 (a) = 900150983cd24fb0d6963f7d28e17f72\nSHA1 (a) = "
        "a9993e364706816aba3e25717850c26c9cd0d89d\nSHA224 (a) = "
        "23097d223405d8228642a477bda255b32aadbce4bda0b3f7e36c9da7\nSHA256 (a) = "
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a sha384 a; cksum -a sha512 a; cksum -a blake2b a",
        "SHA384 (a) = cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed"
        "8086072ba1e7cc2358baeca134c825a7\nSHA512 (a) = "
        "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc"
        "1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f\nBLAKE2b (a) = "
        "ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d17d87c5392aab7"
        "92dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a sm3 a",
        "SM3 (a) = 66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a sha2 -l 256 a; cksum -a sha3 -l 256 a",
        "",
        "cksum: invalid argument 'sha2' for '--algorithm'\nValid arguments are:\n  - "
        "'bsd'\n  - 'sysv'\n  - 'crc'\n  - 'crc32b'\n  - 'md5'\n  - 'sha1'\n  - "
        "'sha224'\n  - 'sha256'\n  - 'sha384'\n  - 'sha512'\n  - 'blake2b'\n  - "
        "'sm3'\nTry 'cksum --help' for more information.\ncksum: invalid argument "
        "'sha3' for '--algorithm'\nValid arguments are:\n  - 'bsd'\n  - 'sysv'\n  - "
        "'crc'\n  - 'crc32b'\n  - 'md5'\n  - 'sha1'\n  - 'sha224'\n  - 'sha256'\n  - "
        "'sha384'\n  - 'sha512'\n  - 'blake2b'\n  - 'sm3'\nTry 'cksum --help' for "
        "more information.\n",
        1,
    ),
    (
        "printf 'abc' > a; cksum -a sha3 a; echo $?",
        "1\n",
        "cksum: invalid argument 'sha3' for '--algorithm'\nValid arguments are:\n  - "
        "'bsd'\n  - 'sysv'\n  - 'crc'\n  - 'crc32b'\n  - 'md5'\n  - 'sha1'\n  - "
        "'sha224'\n  - 'sha256'\n  - 'sha384'\n  - 'sha512'\n  - 'blake2b'\n  - "
        "'sm3'\nTry 'cksum --help' for more information.\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a sha2 a; echo $?",
        "1\n",
        "cksum: invalid argument 'sha2' for '--algorithm'\nValid arguments are:\n  - "
        "'bsd'\n  - 'sysv'\n  - 'crc'\n  - 'crc32b'\n  - 'md5'\n  - 'sha1'\n  - "
        "'sha224'\n  - 'sha256'\n  - 'sha384'\n  - 'sha512'\n  - 'blake2b'\n  - "
        "'sm3'\nTry 'cksum --help' for more information.\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a blake2b -l 128 a; cksum -a md5 -l 128 a; echo $?",
        "BLAKE2b-128 (a) = cf4ab791c62b8d2b2109c90275287816\n1\n",
        "cksum: --length is only supported with --algorithm=blake2b\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a md5 --untagged a; cksum -a crc --untagged a; "
        "cksum --untagged a",
        "900150983cd24fb0d6963f7d28e17f72  a\n1219131554 3 a\n1219131554 3 a\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a md5 --tag a; cksum --tag a",
        "MD5 (a) = 900150983cd24fb0d6963f7d28e17f72\n1219131554 3 a\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a md5 --base64 a; cksum -a md5 --base64 --untagged "
        "a; cksum --base64 a; echo $?",
        "MD5 (a) = kAFQmDzST7DWlj99KOF/cg==\nkAFQmDzST7DWlj99KOF/cg==  a\n1219131554 "
        "3 a\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a md5 --raw a | od -An -tx1; cksum --raw a | od -An "
        "-tx1; cksum -a bsd --raw a | od -An -tx1; cksum -a sysv --raw a | od -An -tx1",
        " 90 01 50 98 3c d2 4f b0 d6 96 3f 7d 28 e1 7f 72\n 48 aa 78 a2\n 40 ac\n 01 "
        "26\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; printf 'b' > b; cksum -a md5 --raw a b; echo $?",
        "1\n",
        "cksum: the --raw option is not supported with multiple files\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a md5 -z a | od -c; cksum -z a | od -c",
        "0000000   M   D   5       (   a   )       =       9   0   0   1   5   "
        "0\n0000020   9   8   3   c   d   2   4   f   b   0   d   6   9   6   3   "
        "f\n0000040   7   d   2   8   e   1   7   f   7   2  \\0\n0000053\n0000000   "
        "1   2   1   9   1   3   1   5   5   4       3       a  \\0\n0000017\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a nope a; echo $?",
        "1\n",
        "cksum: invalid argument 'nope' for '--algorithm'\nValid arguments are:\n  - "
        "'bsd'\n  - 'sysv'\n  - 'crc'\n  - 'crc32b'\n  - 'md5'\n  - 'sha1'\n  - "
        "'sha224'\n  - 'sha256'\n  - 'sha384'\n  - 'sha512'\n  - 'blake2b'\n  - "
        "'sm3'\nTry 'cksum --help' for more information.\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a MD5 a; echo $?",
        "1\n",
        "cksum: invalid argument 'MD5' for '--algorithm'\nValid arguments are:\n  - "
        "'bsd'\n  - 'sysv'\n  - 'crc'\n  - 'crc32b'\n  - 'md5'\n  - 'sha1'\n  - "
        "'sha224'\n  - 'sha256'\n  - 'sha384'\n  - 'sha512'\n  - 'blake2b'\n  - "
        "'sm3'\nTry 'cksum --help' for more information.\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a md a; echo $?",
        "1\n",
        "cksum: invalid argument 'md' for '--algorithm'\nValid arguments are:\n  - "
        "'bsd'\n  - 'sysv'\n  - 'crc'\n  - 'crc32b'\n  - 'md5'\n  - 'sha1'\n  - "
        "'sha224'\n  - 'sha256'\n  - 'sha384'\n  - 'sha512'\n  - 'blake2b'\n  - "
        "'sm3'\nTry 'cksum --help' for more information.\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a sha a; echo $?",
        "1\n",
        "cksum: invalid argument 'sha' for '--algorithm'\nValid arguments are:\n  - "
        "'bsd'\n  - 'sysv'\n  - 'crc'\n  - 'crc32b'\n  - 'md5'\n  - 'sha1'\n  - "
        "'sha224'\n  - 'sha256'\n  - 'sha384'\n  - 'sha512'\n  - 'blake2b'\n  - "
        "'sm3'\nTry 'cksum --help' for more information.\n",
        0,
    ),
    (
        "cksum nosuch; echo $?",
        "1\n",
        "cksum: nosuch: No such file or directory\n",
        0,
    ),
    (
        "mkdir d; cksum d; echo $?",
        "1\n",
        "cksum: d: Is a directory\n",
        0,
    ),
    (
        "mkdir d; printf 'abc' > a; cksum d a nosuch; echo $?",
        "1219131554 3 a\n1\n",
        "cksum: d: Is a directory\ncksum: nosuch: No such file or directory\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a md5 a > s; cksum -c s; echo $?",
        "a: OK\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a md5 a > s; cksum -a sha1 a >> s; cksum -a blake2b "
        "-l 128 a >> s; cksum --check s; echo $?",
        "a: OK\na: OK\na: OK\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; md5sum a > s; cksum -c s; echo $?",
        "1\n",
        "cksum: s: no properly formatted checksum lines found\n",
        0,
    ),
    (
        "printf 'abc' > a; md5sum a > s; cksum -a md5 -c s; echo $?",
        "a: OK\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum a > s; cksum -c s; echo $?",
        "1\n",
        "cksum: s: no properly formatted checksum lines found\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a crc32b a > s; cat s; cksum -c s; echo $?",
        "891568578 3 a\n1\n",
        "cksum: s: no properly formatted checksum lines found\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -c -a bsd a; echo $?",
        "1\n",
        "cksum: --check is not supported with --algorithm={bsd,sysv,crc,crc32b}\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a md5 a > s; printf 'x' > a; cksum -c s; echo $?",
        "a: FAILED\n1\n",
        "cksum: WARNING: 1 computed checksum did NOT match\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a md5 --base64 a > s; cksum -c s; echo $?",
        "a: OK\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum --check --tag a; echo $?",
        "1\n",
        "cksum: the --binary and --text options are meaningless when verifying "
        "checksums\nTry 'cksum --help' for more information.\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum --strict a; echo $?",
        "1\n",
        "cksum: the --strict option is meaningful only when verifying checksums\nTry "
        "'cksum --help' for more information.\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a md5 --untagged --tag a; cksum -a md5 --tag "
        "--untagged a",
        "MD5 (a) = 900150983cd24fb0d6963f7d28e17f72\n900150983cd24fb0d6963f7d28e17f72 "
        " a\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum --text a; echo $?; cksum -b a; echo $?",
        "1\n1219131554 3 a\n0\n",
        "cksum: --text mode is only supported with --untagged\nTry 'cksum --help' for "
        "more information.\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a md5 --text a; echo $?",
        "1\n",
        "cksum: --text mode is only supported with --untagged\nTry 'cksum --help' for "
        "more information.\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a md5 --untagged -b a; echo $?",
        "900150983cd24fb0d6963f7d28e17f72 *a\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -l 8 a; echo $?",
        "1\n",
        "cksum: --length is only supported with --algorithm=blake2b\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a blake2b -l 7 a; echo $?",
        "1\n",
        "cksum: invalid length: '7'\ncksum: length is not a multiple of 8\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a blake2b -l 1024 a; echo $?",
        "BLAKE2b (a) = ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d"
        "17d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a sha2 -l 128 a; echo $?",
        "1\n",
        "cksum: invalid argument 'sha2' for '--algorithm'\nValid arguments are:\n  - "
        "'bsd'\n  - 'sysv'\n  - 'crc'\n  - 'crc32b'\n  - 'md5'\n  - 'sha1'\n  - "
        "'sha224'\n  - 'sha256'\n  - 'sha384'\n  - 'sha512'\n  - 'blake2b'\n  - "
        "'sm3'\nTry 'cksum --help' for more information.\n",
        0,
    ),
    (
        "cksum --bogus; echo $?",
        "1\n",
        "cksum: unrecognized option '--bogus'\nTry 'cksum --help' for more "
        "information.\n",
        0,
    ),
    (
        "cksum -x; echo $?",
        "1\n",
        "cksum: invalid option -- 'x'\nTry 'cksum --help' for more information.\n",
        0,
    ),
    (
        "cksum -a; echo $?",
        "1\n",
        "cksum: option requires an argument -- 'a'\nTry 'cksum --help' for more "
        "information.\n",
        0,
    ),
    (
        "head -c 100000 /dev/zero > z; cksum z; cksum -a bsd z; cksum -a sysv z; "
        "cksum -a crc32b z",
        "1260869142 100000 z\n00000    98 z\n0 196 z\n3557922173 100000 z\n",
        "",
        0,
    ),
    (
        "seq 1 20000 > n; cksum n; cksum -a bsd n; cksum -a sysv n; cksum -a crc32b n",
        "3231941463 108894 n\n01918   107 n\n52859 213 n\n1170430103 108894 n\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; sum a; sum -r a; sum -s a; sum --sysv a",
        "16556     1 a\n16556     1 a\n294 1 a\n294 1 a\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; printf 'hello\\n' > b; sum a b; sum -s a b",
        "16556     1 a\n36979     1 b\n294 1 a\n542 1 b\n",
        "",
        0,
    ),
    (
        "printf abc | sum; printf abc | sum -s; printf abc | sum -",
        "16556     1\n294 1\n16556     1 -\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; sum a - < a; sum -s a - < a",
        "16556     1 a\n16556     1 -\n294 1 a\n294 1 -\n",
        "",
        0,
    ),
    (
        "sum nosuch; echo $?",
        "1\n",
        "sum: nosuch: No such file or directory\n",
        0,
    ),
    (
        "mkdir d; sum d; echo $?; sum -s d; echo $?",
        "1\n1\n",
        "sum: d: Is a directory\nsum: d: Is a directory\n",
        0,
    ),
    (
        "mkdir d; printf 'abc' > a; sum d a nosuch; echo $?",
        "16556     1 a\n1\n",
        "sum: d: Is a directory\nsum: nosuch: No such file or directory\n",
        0,
    ),
    (
        "head -c 100000 /dev/zero > z; sum z; sum -s z",
        "00000    98 z\n0 196 z\n",
        "",
        0,
    ),
    (
        "seq 1 20000 > n; sum n; sum -s n",
        "01918   107 n\n52859 213 n\n",
        "",
        0,
    ),
    (
        ": > e; sum e; sum -s e",
        "00000     0 e\n0 0 e\n",
        "",
        0,
    ),
    (
        "sum --bogus; echo $?",
        "1\n",
        "sum: unrecognized option '--bogus'\nTry 'sum --help' for more information.\n",
        0,
    ),
    (
        "sum -x; echo $?",
        "1\n",
        "sum: invalid option -- 'x'\nTry 'sum --help' for more information.\n",
        0,
    ),
    (
        "printf 'abc' > a; sum -r -s a; sum -s -r a",
        "294 1 a\n16556     1 a\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a blake2b -l 128 --untagged a > s; cat s; cksum -a "
        "blake2b -c s; cksum -a blake2b -l 128 -c s; echo $?",
        "cf4ab791c62b8d2b2109c90275287816  a\na: OK\na: OK\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a md5 --untagged --base64 a > s; cksum -a md5 -c s; "
        "echo $?",
        "a: OK\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a sha1 a > s; cksum -a md5 -c s; echo $?",
        "1\n",
        "cksum: s: no properly formatted checksum lines found\n",
        0,
    ),
    (
        "printf 'abc' > a; printf 'MD5 (a) = 900150983cd24fb0d6963f7d28e17f72\\nSHA1 "
        "(a) = 0000\\njunk\\n' > s; cksum -c s; echo $?",
        "a: OK\n0\n",
        "cksum: WARNING: 2 lines are improperly formatted\n",
        0,
    ),
    (
        "printf 'abc' > a; printf 'MD5 (a) = 900150983cd24fb0d6963f7d28e17f72\\njunk\\"
        "n' > s; cksum -c -w s; echo $?; cksum -c --strict s; echo $?",
        "a: OK\n0\na: OK\n1\n",
        "cksum: s: 2: improperly formatted MD5 checksum line\ncksum: WARNING: 1 line "
        "is improperly formatted\ncksum: WARNING: 1 line is improperly formatted\n",
        0,
    ),
    (
        "printf 'abc' > a; printf 'MD5 (a) = 900150983cd24fb0d6963f7d28e17f72\\nMD5 "
        "(gone) = 900150983cd24fb0d6963f7d28e17f72\\n' > s; cksum -c s; echo $?; "
        "cksum -c --ignore-missing s; echo $?; cksum -c --quiet s; echo $?; cksum -c "
        "--status s; echo $?",
        "a: OK\ngone: FAILED open or read\n1\na: OK\n0\ngone: FAILED open or "
        "read\n1\n1\n",
        "cksum: gone: No such file or directory\ncksum: WARNING: 1 listed file could "
        "not be read\ncksum: gone: No such file or directory\ncksum: WARNING: 1 "
        "listed file could not be read\ncksum: gone: No such file or directory\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a md5 a | cksum -c; echo $?; cksum -a md5 a | cksum "
        "-c -; echo $?",
        "a: OK\n0\na: OK\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a sm3 a > s; cksum -c s; echo $?",
        "a: OK\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a blake2b -l 256 a > s; cat s; cksum -c s; echo $?",
        "BLAKE2b-256 (a) = bddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d"
        "52319\na: OK\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; printf 'BLAKE2b-7 (a) = 00\\n' > s; cksum -c s; echo $?",
        "1\n",
        "cksum: s: no properly formatted checksum lines found\n",
        0,
    ),
    (
        "printf 'abc' > a; printf 'BLAKE2b-128 (a) = 00\\n' > s; cksum -c s; echo $?",
        "1\n",
        "cksum: s: no properly formatted checksum lines found\n",
        0,
    ),
    (
        "printf 'abc' > a; printf 'CRC (a) = 1219131554\\n' > s; cksum -c s; echo $?",
        "1\n",
        "cksum: s: no properly formatted checksum lines found\n",
        0,
    ),
    (
        "printf 'abc' > a; printf 'md5 (a) = 900150983cd24fb0d6963f7d28e17f72\\n' > "
        "s; cksum -c s; echo $?",
        "1\n",
        "cksum: s: no properly formatted checksum lines found\n",
        0,
    ),
    (
        "printf 'abc' > a; printf 'MD5(a)= 900150983cd24fb0d6963f7d28e17f72\\n' > s; "
        "cksum -c s; echo $?",
        "a: OK\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; printf 'MD5 (a) = 900150983CD24FB0D6963F7D28E17F72\\n' > "
        "s; cksum -c s; echo $?",
        "a: OK\n0\n",
        "",
        0,
    ),
    (
        "printf 'x' > 'a b'; printf 'y' > 'c\\d'; printf 'z' > \"$(printf 'e\\nf')\"; "
        "cksum 'a b' 'c\\d' \"$(printf 'e\\nf')\"; cksum -a md5 'c\\d' \"$(printf "
        "'e\\nf')\"; cksum -a md5 --untagged 'c\\d' \"$(printf 'e\\nf')\"",
        "12738659 1 a b\n3537609151 1 c\\d\n2687565420 1 e\nf\n\\MD5 (c\\\\d) = "
        "415290769594460e2e485922904f345d\n\\MD5 (e\\nf) = "
        "fbade9e36a3f36d3d676c1b808451dd7\n\\415290769594460e2e485922904f345d  "
        "c\\\\d\n\\fbade9e36a3f36d3d676c1b808451dd7  e\\nf\n",
        "",
        0,
    ),
    (
        "printf 'y' > 'c\\d'; printf 'z' > \"$(printf 'e\\nf')\"; md5sum 'c\\d' "
        "\"$(printf 'e\\nf')\"; md5sum --tag 'c\\d'; md5sum -z 'c\\d' | od -c | head "
        "-2",
        "\\415290769594460e2e485922904f345d  c\\\\d\n\\fbade9e36a3f36d3d676c1b808451dd"
        "7  e\\nf\n\\MD5 (c\\\\d) = 415290769594460e2e485922904f345d\n0000000   4   1 "
        "  5   2   9   0   7   6   9   5   9   4   4   6   0   e\n0000020   2   e   4 "
        "  8   5   9   2   2   9   0   4   f   3   4   5   d\n",
        "",
        0,
    ),
    (
        "printf 'y' > 'c\\d'; printf 'z' > \"$(printf 'e\\nf')\"; cksum -a bsd 'c\\d' "
        "\"$(printf 'e\\nf')\"; sum -s 'c\\d' \"$(printf 'e\\nf')\"",
        "00121     1 c\\d\n00122     1 e\nf\n121 1 c\\d\n122 1 e\nf\n",
        "",
        0,
    ),
    (
        "printf 'y' > 'c\\d'; printf 'z' > \"$(printf 'e\\nf')\"; cksum -a md5 'c\\d' "
        "\"$(printf 'e\\nf')\" > s; cksum -c s; echo $?",
        "\\c\\\\d: OK\n\\e\\nf: OK\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum --algorithm=md5 a; cksum --algo md5 a; cksum --untag "
        "-a md5 a; echo $?",
        "MD5 (a) = 900150983cd24fb0d6963f7d28e17f72\nMD5 (a) = "
        "900150983cd24fb0d6963f7d28e17f72\n900150983cd24fb0d6963f7d28e17f72  a\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a md5 -a sha1 a; echo $?",
        "SHA1 (a) = a9993e364706816aba3e25717850c26c9cd0d89d\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a blake2b -l 128 -l 256 a; echo $?",
        "BLAKE2b-256 (a) = bddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d"
        "52319\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a blake2b -l x a; echo $?",
        "1\n",
        "cksum: invalid length: 'x'\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a blake2b -l 0 a; echo $?",
        "BLAKE2b (a) = ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d"
        "17d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum --raw a b; echo $?",
        "1\n",
        "cksum: the --raw option is not supported with multiple files\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum --raw < a | od -An -tx1; cksum -a crc32b --raw a | "
        "od -An -tx1",
        " 48 aa 78 a2\n 35 24 41 c2\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a sha512 --base64 a; cksum -a blake2b -l 8 --base64 "
        "a",
        "SHA512 (a) = 3a81oZNherrMQXNJriBBMRLm+k6JqX6iCp7u5ktV05ohkpkqJ0/BqDa6PCOj/uu9"
        "RU1EI2Q86A4qmslPpUyknw==\nBLAKE2b-8 (a) = aw==\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a md5 --zero --untagged a | od -c | head -2",
        "0000000   9   0   0   1   5   0   9   8   3   c   d   2   4   f   b   "
        "0\n0000020   d   6   9   6   3   f   7   d   2   8   e   1   7   f   7   2\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -c --zero s; echo $?",
        "1\n",
        "cksum: the --zero option is not supported when verifying checksums\nTry "
        "'cksum --help' for more information.\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a md5 -c --warn --status nosuch; echo $?",
        "1\n",
        "cksum: nosuch: No such file or directory\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -c nosuch; echo $?",
        "1\n",
        "cksum: nosuch: No such file or directory\n",
        0,
    ),
    (
        "mkdir d; cksum -c d; echo $?",
        "1\n",
        "cksum: d: read error\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum --ignore-missing a; echo $?; cksum --quiet a; echo "
        "$?; cksum --status a; echo $?; cksum -w a; echo $?",
        "1\n1\n1\n1\n",
        "cksum: the --ignore-missing option is meaningful only when verifying "
        "checksums\nTry 'cksum --help' for more information.\ncksum: the --quiet "
        "option is meaningful only when verifying checksums\nTry 'cksum --help' for "
        "more information.\ncksum: the --status option is meaningful only when "
        "verifying checksums\nTry 'cksum --help' for more information.\ncksum: the "
        "--warn option is meaningful only when verifying checksums\nTry 'cksum "
        "--help' for more information.\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum --tag --text a; echo $?; cksum --untagged --text a; "
        "echo $?",
        "1\n1219131554 3 a\n0\n",
        "cksum: --text mode is only supported with --untagged\nTry 'cksum --help' for "
        "more information.\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a md5 --untagged --text a; echo $?",
        "900150983cd24fb0d6963f7d28e17f72  a\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -c -a crc32b a; echo $?; cksum -c -a sysv a; echo "
        "$?; cksum -c a; echo $?",
        "1\n1\n1\n",
        "cksum: --check is not supported with --algorithm={bsd,sysv,crc,crc32b}\ncksum"
        ": --check is not supported with --algorithm={bsd,sysv,crc,crc32b}\ncksum: a: "
        "no properly formatted checksum lines found\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a md5 -c --base64 a; echo $?; cksum -a md5 -c --raw "
        "a; echo $?",
        "1\n1\n",
        "cksum: a: no properly formatted checksum lines found\ncksum: a: no properly "
        "formatted checksum lines found\n",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a md5 -c --untagged a; echo $?",
        "1\n",
        "cksum: a: no properly formatted checksum lines found\n",
        0,
    ),
    (
        "printf 'abc' > a; sum --sysv --bogus; echo $?; sum -r -x; echo $?",
        "1\n1\n",
        "sum: unrecognized option '--bogus'\nTry 'sum --help' for more "
        "information.\nsum: invalid option -- 'x'\nTry 'sum --help' for more "
        "information.\n",
        0,
    ),
    (
        "printf 'abc' > a; sum -- a; cksum -- a",
        "16556     1 a\n1219131554 3 a\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; sum --s a; sum --sy a; echo $?",
        "294 1 a\n294 1 a\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; cksum -a sha1 a; printf abc | sha1sum",
        "SHA1 (a) = a9993e364706816aba3e25717850c26c9cd0d89d\na9993e364706816aba3e2571"
        "7850c26c9cd0d89d  -\n",
        "",
        0,
    ),
    (
        "printf '' | cksum; printf '' | cksum -a bsd; printf '' | cksum -a sysv; "
        "printf '' | cksum -a md5",
        "4294967295 0\n00000     0\n0 0\nMD5 (-) = d41d8cd98f00b204e9800998ecf8427e\n",
        "",
        0,
    ),
    (
        "awk 'BEGIN{for(i=0;i<200;i++)printf \"%c\", 255-i}' > hi; cksum hi; sum hi; "
        "sum -s hi; cksum -a crc32b hi",
        "1205154938 200 hi\n65119     1 hi\n31100 1 hi\n1341896731 200 hi\n",
        "",
        0,
    ),
    (
        "printf 'y' > 'c\\d'; printf 'z' > \"$(printf 'e\\nf')\"; printf 'w' > "
        "\"$(printf 'g\\rh')\"; md5sum 'c\\d' \"$(printf 'e\\nf')\" \"$(printf "
        "'g\\rh')\" | od -c | head; md5sum --tag \"$(printf 'g\\rh')\" | od -c | head "
        "-3",
        "0000000   \\   4   1   5   2   9   0   7   6   9   5   9   4   4   6   "
        "0\n0000020   e   2   e   4   8   5   9   2   2   9   0   4   f   3   4   "
        "5\n0000040   d           c   \\   \\   d  \\n   \\   f   b   a   d   e   9   "
        "e\n0000060   3   6   a   3   f   3   6   d   3   d   6   7   6   c   1   "
        "b\n0000100   8   0   8   4   5   1   d   d   7           e   \\   n   f  "
        "\\n\n0000120   \\   f   1   2   9   0   1   8   6   a   5   d   0   b   1   "
        "c\n0000140   e   a   b   2   7   f   4   e   7   7   c   0   c   5   d   "
        "6\n0000160   8           g   \\   r   h  \\n\n0000170\n0000000   \\   M   D  "
        " 5       (   g   \\   r   h   )       =       f   1\n0000020   2   9   0   1 "
        "  8   6   a   5   d   0   b   1   c   e   a   b\n0000040   2   7   f   4   e "
        "  7   7   c   0   c   5   d   6   8  \\n\n",
        "",
        0,
    ),
    (
        "printf 'y' > 'c\\d'; printf '\\\\415290769594460e2e485922904f345d  "
        "c\\\\\\\\d\\n' > s; cat s; md5sum -c s; echo $?",
        "\\415290769594460e2e485922904f345d  c\\\\d\n\\c\\\\d: OK\n0\n",
        "",
        0,
    ),
    (
        "printf 'y' > 'c\\d'; printf '415290769594460e2e485922904f345d  c\\\\d\\n' > "
        "s; cat s; md5sum -c s; echo $?",
        "415290769594460e2e485922904f345d  c\\d\n\\c\\\\d: OK\n0\n",
        "",
        0,
    ),
    (
        "printf 'z' > 'e\\nf'; printf 'z' > \"$(printf 'e\\nf')\"; printf "
        "'\\\\fbade9e36a3f36d3d676c1b808451dd7  e\\\\nf\\n' > s; md5sum -c s; echo $?",
        "\\e\\nf: OK\n0\n",
        "",
        0,
    ),
    (
        "printf '\\\\fbade9e36a3f36d3d676c1b808451dd7  e\\\\qf\\n' > s; md5sum -c s; "
        "echo $?",
        "1\n",
        "md5sum: s: no properly formatted checksum lines found\n",
        0,
    ),
    (
        "printf 'y' > 'c\\d'; md5sum -z 'c\\d' | od -c | head -3; md5sum -z --tag "
        "'c\\d' | od -c | head -3",
        "0000000   4   1   5   2   9   0   7   6   9   5   9   4   4   6   0   "
        "e\n0000020   2   e   4   8   5   9   2   2   9   0   4   f   3   4   5   "
        "d\n0000040           c   \\   d  \\0\n0000000   M   D   5       (   c   \\   "
        "d   )       =       4   1   5   2\n0000020   9   0   7   6   9   5   9   4   "
        "4   6   0   e   2   e   4   8\n0000040   5   9   2   2   9   0   4   f   3   "
        "4   5   d  \\0\n",
        "",
        0,
    ),
    (
        "printf 'y' > 'c\\d'; md5sum 'c\\d' | md5sum -c; echo $?",
        "\\c\\\\d: OK\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; printf 'MD5 (a) = 900150983cd24fb0d6963f7d28e17f72\\r\\n' "
        "> s; md5sum -c s; echo $?; cksum -c s; echo $?",
        "a: OK\n0\na: OK\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; printf 'SHA256 (a) = "
        "ungA2v4BP+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=\\nBLAKE2b-256 (a) = "
        "vd2BPGNCOXIxce8/7phXm5SWTjuxyz5CcmLIwGjVIxk=\\n' > s; cksum -c s; echo $?",
        "a: FAILED\na: OK\n1\n",
        "cksum: WARNING: 1 computed checksum did NOT match\n",
        0,
    ),
    (
        "printf 'abc' > a; printf 'BLAKE2b (a) = "
        "bddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319\\n' > s; "
        "cksum -c s; echo $?; b2sum -c s; echo $?",
        "1\n1\n",
        "cksum: s: no properly formatted checksum lines found\nb2sum: s: no properly "
        "formatted checksum lines found\n",
        0,
    ),
    (
        "printf 'abc' > a; printf 'bddd813c634239723171ef3fee98579b94964e3bb1cb3e42726"
        "2c8c068d52319  a\\n' > s; cksum -a blake2b -c s; echo $?; b2sum -c s; echo "
        "$?; cksum -a blake2b -l 128 -c s; echo $?",
        "a: OK\n0\na: OK\n0\na: OK\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; printf 'MD5 (a) = 900150983cd24fb0d6963f7d28e17f72\\0' > "
        "s; md5sum -c s; echo $?",
        "1\n",
        "md5sum: s: no properly formatted checksum lines found\n",
        0,
    ),
    (
        "printf 'abc' > a; printf 'MD5 () = 900150983cd24fb0d6963f7d28e17f72\\n9001509"
        "83cd24fb0d6963f7d28e17f72  \\n' > s; md5sum -c s; echo $?",
        ": FAILED open or read\n : FAILED open or read\n1\n",
        "md5sum: '': No such file or directory\nmd5sum: ' ': No such file or "
        "directory\nmd5sum: WARNING: 2 listed files could not be read\n",
        0,
    ),
    (
        "printf 'y' > 'c\\d'; printf 'z' > \"$(printf 'e\\nf')\"; md5sum -c <(md5sum "
        "'c\\d' \"$(printf 'e\\nf')\"); echo $?",
        "\\c\\\\d: OK\n\\e\\nf: OK\n0\n",
        "",
        0,
    ),
    (
        "printf abc > a; printf 'junk\\nMD5 (a) = "
        "900150983cd24fb0d6963f7d28e17f72\\n' > s; cksum -c -w s; echo $?",
        "a: OK\n0\n",
        "cksum: s: 1: improperly formatted CRC checksum line\ncksum: WARNING: 1 line "
        "is improperly formatted\n",
        0,
    ),
    (
        "printf abc > a; printf 'SHA1 (a) = a9993e364706816aba3e25717850c26c9cd0d89d\\"
        "njunk\\n' > s; cksum -c -w s; echo $?",
        "a: OK\n0\n",
        "cksum: s: 2: improperly formatted SHA1 checksum line\ncksum: WARNING: 1 line "
        "is improperly formatted\n",
        0,
    ),
    (
        "printf abc > a; printf 'junk\\n' > s; cksum -c -w s; echo $?; cksum -a "
        "sha256 -c -w s; echo $?; cksum -a blake2b -c -w s; echo $?; cksum -a blake2b "
        "-l 128 -c -w s; echo $?",
        "1\n1\n1\n1\n",
        "cksum: s: 1: improperly formatted CRC checksum line\ncksum: s: no properly "
        "formatted checksum lines found\ncksum: s: 1: improperly formatted SHA256 "
        "checksum line\ncksum: s: no properly formatted checksum lines found\ncksum: "
        "s: 1: improperly formatted BLAKE2b checksum line\ncksum: s: no properly "
        "formatted checksum lines found\ncksum: s: 1: improperly formatted BLAKE2b "
        "checksum line\ncksum: s: no properly formatted checksum lines found\n",
        0,
    ),
    (
        "printf abc > a; printf 'junk\\nMD5 (a) = "
        "900150983cd24fb0d6963f7d28e17f72\\n' > s; sha1sum -c -w s; echo $?; b2sum -c "
        "-w s; echo $?; b2sum -l 128 -c -w s; echo $?",
        "1\n1\n1\n",
        "sha1sum: s: 1: improperly formatted SHA1 checksum line\nsha1sum: s: 2: "
        "improperly formatted SHA1 checksum line\nsha1sum: s: no properly formatted "
        "checksum lines found\nb2sum: s: 1: improperly formatted BLAKE2b checksum "
        "line\nb2sum: s: 2: improperly formatted BLAKE2b checksum line\nb2sum: s: no "
        "properly formatted checksum lines found\nb2sum: s: 1: improperly formatted "
        "BLAKE2b checksum line\nb2sum: s: 2: improperly formatted BLAKE2b checksum "
        "line\nb2sum: s: no properly formatted checksum lines found\n",
        0,
    ),
    (
        "printf abc > a; cksum -a blake2b -l 256 --base64 a; cksum -a blake2b -l 256 "
        "--base64 a > s; cksum -c s; echo $?",
        "BLAKE2b-256 (a) = vd2BPGNCOXIxce8/7phXm5SWTjuxyz5CcmLIwGjVIxk=\na: OK\n0\n",
        "",
        0,
    ),
    (
        "printf abc > a; cksum -a blake2b --untagged -l 256 --base64 a > s; cat s; "
        "cksum -a blake2b -c s; echo $?; cksum -a blake2b -l 256 -c s; echo $?",
        "vd2BPGNCOXIxce8/7phXm5SWTjuxyz5CcmLIwGjVIxk=  a\n1\n1\n",
        "cksum: s: no properly formatted checksum lines found\ncksum: s: no properly "
        "formatted checksum lines found\n",
        0,
    ),
    (
        "printf abc > a; cksum -a md5 --untagged - < a; cksum -a md5 - < a; cksum -a "
        "md5 < a; cksum -a md5 --untagged < a",
        "900150983cd24fb0d6963f7d28e17f72  -\nMD5 (-) = "
        "900150983cd24fb0d6963f7d28e17f72\nMD5 (-) = "
        "900150983cd24fb0d6963f7d28e17f72\n900150983cd24fb0d6963f7d28e17f72  -\n",
        "",
        0,
    ),
    (
        "printf abc > a; cksum -a md5 --raw < a | od -An -tx1; cksum -a sha1 --raw "
        "--base64 a | od -An -tx1 | head -2; cksum -a sha1 --base64 --raw a | od -An "
        "-tx1 | head -2",
        " 90 01 50 98 3c d2 4f b0 d6 96 3f 7d 28 e1 7f 72\n",
        "cksum: --base64 and --raw are mutually exclusive\nTry 'cksum --help' for "
        "more information.\ncksum: --base64 and --raw are mutually exclusive\nTry "
        "'cksum --help' for more information.\n",
        0,
    ),
    (
        "printf abc > a; cksum --raw -a md5 --untagged a | od -An -tx1; cksum --raw "
        "-z a | od -An -tx1",
        " 90 01 50 98 3c d2 4f b0 d6 96 3f 7d 28 e1 7f 72\n 48 aa 78 a2\n",
        "",
        0,
    ),
    (
        "printf 'y' > 'c\\d'; cksum -a md5 --untagged -z 'c\\d' | od -c | tail -2; "
        "cksum -a md5 -z 'c\\d' | od -c | head -2",
        "0000040           c   \\   d  \\0\n0000046\n0000000   M   D   5       (   c  "
        " \\   d   )       =       4   1   5   2\n0000020   9   0   7   6   9   5   9 "
        "  4   4   6   0   e   2   e   4   8\n",
        "",
        0,
    ),
    (
        "printf abc > a; printf '\\\\MD5 (a) = 900150983cd24fb0d6963f7d28e17f72\\n\\\\"
        "900150983cd24fb0d6963f7d28e17f72 a\\n' > s; md5sum -c s; echo $?",
        "a: OK\na: OK\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; printf '900150983cd24fb0d6963f7d28e17f72  a\\n' > s; cksum "
        "-a md5 -c s s; echo $?",
        "a: OK\na: OK\n0\n",
        "",
        0,
    ),
    (
        "printf 'abc' > a; printf '900150983cd24fb0d6963f7d28e17f72 a\\n' > s; printf "
        "'900150983cd24fb0d6963f7d28e17f72  a\\n' > t; md5sum -c s t; echo $?",
        "a: OK\n a: FAILED open or read\n1\n",
        "md5sum: ' a': No such file or directory\nmd5sum: WARNING: 1 listed file "
        "could not be read\n",
        0,
    ),
    (
        "printf 'abc' > a; printf '900150983cd24fb0d6963f7d28e17f72  a\\n' > s; "
        "printf '900150983cd24fb0d6963f7d28e17f72 a\\n' > t; md5sum -c s t; echo $?",
        "a: OK\n1\n",
        "md5sum: t: no properly formatted checksum lines found\n",
        0,
    ),
    (
        "printf abc > a; cksum -a md5 -b --untagged a; echo $?",
        "900150983cd24fb0d6963f7d28e17f72 *a\n0\n",
        "",
        0,
    ),
    (
        "printf abc > a; cksum -a md5 -b --tag --untagged a; echo $?",
        "900150983cd24fb0d6963f7d28e17f72  a\n0\n",
        "",
        0,
    ),
    (
        "printf abc > a; cksum -a md5 --untagged -t a; echo $?",
        "900150983cd24fb0d6963f7d28e17f72  a\n0\n",
        "",
        0,
    ),
    (
        "printf abc > a; cksum -a md5 -t --untagged a; echo $?",
        "900150983cd24fb0d6963f7d28e17f72  a\n0\n",
        "",
        0,
    ),
    (
        "printf abc > a; cksum -a md5 -b --text --untagged a; echo $?",
        "900150983cd24fb0d6963f7d28e17f72  a\n0\n",
        "",
        0,
    ),
    (
        "printf abc > a; cksum -a md5 --text --untagged -b a; echo $?",
        "900150983cd24fb0d6963f7d28e17f72 *a\n0\n",
        "",
        0,
    ),
    (
        "printf abc > a; cksum --text --tag a; echo $?",
        "1219131554 3 a\n0\n",
        "",
        0,
    ),
    (
        "printf abc > a; cksum --text --untagged --tag a; echo $?",
        "1219131554 3 a\n0\n",
        "",
        0,
    ),
    (
        "printf abc > a; cksum -t --untagged a; echo $?",
        "1219131554 3 a\n0\n",
        "",
        0,
    ),
    (
        "printf abc > a; cksum -a md5 -b a; echo $?",
        "MD5 (a) = 900150983cd24fb0d6963f7d28e17f72\n0\n",
        "",
        0,
    ),
    (
        "printf abc > a; cksum -a md5 -t a; echo $?",
        "1\n",
        "cksum: --text mode is only supported with --untagged\nTry 'cksum --help' for "
        "more information.\n",
        0,
    ),
    (
        "printf abc > a; cksum -a md5 -b -t a; echo $?",
        "1\n",
        "cksum: --text mode is only supported with --untagged\nTry 'cksum --help' for "
        "more information.\n",
        0,
    ),
    (
        "printf abc > a; cksum -a md5 -t -b a; echo $?",
        "MD5 (a) = 900150983cd24fb0d6963f7d28e17f72\n0\n",
        "",
        0,
    ),
    (
        "printf abc > a; cksum -a md5 a > s; cksum -c -b s; echo $?; cksum -c -t s; "
        "echo $?; cksum -c --tag --untagged s; echo $?; cksum -c --untagged s; echo "
        "$?; cksum -c -b --untagged s; echo $?; cksum -c --untagged -b s; echo $?",
        "1\n1\na: OK\n0\na: OK\n0\n1\n1\n",
        "cksum: the --binary and --text options are meaningless when verifying "
        "checksums\nTry 'cksum --help' for more information.\ncksum: --text mode is "
        "only supported with --untagged\nTry 'cksum --help' for more "
        "information.\ncksum: the --binary and --text options are meaningless when "
        "verifying checksums\nTry 'cksum --help' for more information.\ncksum: the "
        "--binary and --text options are meaningless when verifying checksums\nTry "
        "'cksum --help' for more information.\n",
        0,
    ),
    (
        "printf abc > a; cksum -a md5 a > s; cksum -c --tag -t --untagged s; echo $?; "
        "cksum -c -t --tag s; echo $?",
        "a: OK\n0\n1\n",
        "cksum: the --binary and --text options are meaningless when verifying "
        "checksums\nTry 'cksum --help' for more information.\n",
        0,
    ),
    (
        "printf abc > a; cksum --binary a; cksum --text --untagged a; echo $?",
        "1219131554 3 a\n1219131554 3 a\n0\n",
        "",
        0,
    ),
    (
        "printf abc > a; md5sum --tag -t a; echo $?; md5sum -t --tag a; echo $?; "
        "md5sum -b --tag a; echo $?",
        "1\nMD5 (a) = 900150983cd24fb0d6963f7d28e17f72\n0\nMD5 (a) = "
        "900150983cd24fb0d6963f7d28e17f72\n0\n",
        "md5sum: --tag does not support --text mode\nTry 'md5sum --help' for more "
        "information.\n",
        0,
    ),
    (
        "printf abc > a; cksum -a md5 --untagged --raw a | od -An -tx1; cksum -a md5 "
        "--raw --tag a | od -An -tx1",
        " 90 01 50 98 3c d2 4f b0 d6 96 3f 7d 28 e1 7f 72\n 90 01 50 98 3c d2 4f b0 "
        "d6 96 3f 7d 28 e1 7f 72\n",
        "",
        0,
    ),
    (
        "printf abc > a; cksum -a sm3 --untagged a; cksum -a sm3 --base64 a",
        "66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0  a\nSM3 (a) "
        "= Zsfw9GLu7dnR8tRr3BDk4kFnxIdc8veiKX2gK49LqOA=\n",
        "",
        0,
    ),
    (
        "printf abc > a; cksum -a blake2b -l 256 --untagged a; cksum -a blake2b -l "
        "512 a",
        "bddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319  a\nBLAKE2b "
        "(a) = ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d17d87c53"
        "92aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923\n",
        "",
        0,
    ),
    (
        "printf 'y' > 'c\\d'; cksum -a md5 --untagged -b 'c\\d'; cksum -a md5 "
        "--base64 'c\\d'",
        "\\415290769594460e2e485922904f345d *c\\\\d\n\\MD5 (c\\\\d) = "
        "QVKQdpWURg4uSFkikE80XQ==\n",
        "",
        0,
    ),
    (
        "printf abc > a; cksum -a md5 -c --status --ignore-missing s; echo $?",
        "1\n",
        "cksum: s: No such file or directory\n",
        0,
    ),
    (
        "printf abc > a; cksum -a crc -c --untagged a; echo $?",
        "1\n",
        "cksum: --check is not supported with --algorithm={bsd,sysv,crc,crc32b}\n",
        0,
    ),
    (
        "printf abc | sum -r; printf abc | sum -s -; printf abc > a; sum -s a -r; "
        "echo $?",
        "16556     1\n294 1 -\n16556     1 a\n0\n",
        "",
        0,
    ),
    (
        "printf abc > a; sum -r --sysv a; sum --sysv -r a",
        "294 1 a\n16556     1 a\n",
        "",
        0,
    ),
    (
        "md5sum ''; echo $?",
        "1\n",
        "md5sum: '': No such file or directory\n",
        0,
    ),
    (
        "cksum ''; echo $?",
        "1\n",
        "cksum: '': No such file or directory\n",
        0,
    ),
    (
        "sum ''; echo $?",
        "1\n",
        "sum: '': No such file or directory\n",
        0,
    ),
    (
        "cksum -a sha1 ''; echo $?",
        "1\n",
        "cksum: '': No such file or directory\n",
        0,
    ),
    (
        "printf 'MD5 () = 900150983cd24fb0d6963f7d28e17f72\\n' > s; md5sum -c "
        "--ignore-missing s; echo $?",
        "1\n",
        "md5sum: s: no file was verified\n",
        0,
    ),
    (
        "printf 'MD5 () = 900150983cd24fb0d6963f7d28e17f72\\n' > s; cksum -c s; echo "
        "$?",
        ": FAILED open or read\n1\n",
        "cksum: '': No such file or directory\ncksum: WARNING: 1 listed file could "
        "not be read\n",
        0,
    ),
    (
        "echo a > a; sha1sum a > s; echo bad >> s; sha1sum -c --status "
        "--warn s; echo $?",
        "a: OK\n0\n",
        "sha1sum: s: 2: improperly formatted SHA1 checksum line\nsha1sum: "
        "WARNING: 1 line is improperly formatted\n",
        0,
    ),
    (
        "echo a > a; sha1sum a > s; echo bad >> s; sha1sum -c --warn "
        "--status s; echo $?",
        "0\n",
        "",
        0,
    ),
    (
        "echo a > a; sha1sum a > s; echo bad >> s; sha1sum -c --status "
        "--quiet s; echo $?",
        "0\n",
        "sha1sum: WARNING: 1 line is improperly formatted\n",
        0,
    ),
    (
        "echo a > a; sha1sum a > s; echo bad >> s; sha1sum -c --warn --quiet "
        "s; echo $?",
        "0\n",
        "sha1sum: WARNING: 1 line is improperly formatted\n",
        0,
    ),
    (
        "echo a > a; sha1sum a > s; echo bad >> s; sha1sum -c --quiet --warn "
        "s; echo $?",
        "a: OK\n0\n",
        "sha1sum: s: 2: improperly formatted SHA1 checksum line\nsha1sum: "
        "WARNING: 1 line is improperly formatted\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_CHECKSUM)
async def test_checksum_answers_as_gnu_coreutils_does(
    line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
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


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "code", "out", "err"),
    [
        ("md5sum $'g\\xff' | md5sum -c", 0, b"g\xff: OK\n", b""),
        (
            "md5sum --tag $'g\\xff'",
            0,
            b"MD5 (g\xff) = dd8c6a395b5dd36c56d23275028f526c\n",
            b"",
        ),
        (
            "sha256sum $'g\\xff' > s; echo c > $'g\\xff'; sha256sum -c s",
            1,
            b"g\xff: FAILED\n",
            b"sha256sum: WARNING: 1 computed checksum did NOT match\n",
        ),
    ],
)
async def test_a_list_checks_a_name_that_is_not_utf8(
    line: str, code: int, out: bytes, err: bytes
):
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC)
    try:
        await ws.shell(
            "cd /data; printf 'b\\na\\n' > f; printf 'a\\nb\\n' > $'g\\xff'"
        )
        io = await ws.shell(line)
        assert (
            io.exit_code,
            await io.materialize_stdout(),
            await io.materialize_stderr(),
        ) == (code, out, err)
    finally:
        await ws.close()


class Tally(RAMVFS):
    """A mount that shows a ``.tally`` file as other text than it stores."""

    renderers = {".tally": "read_tally"}

    async def read_tally(self, path: PathSpec) -> bytes:
        return b"shown\n"


@pytest.mark.asyncio
async def test_a_list_checks_the_bytes_the_sum_was_taken_of():
    ws = Workspace({"/data": Tally()}, mode=MountMode.EXEC)
    try:
        io = await ws.shell(
            "cd /data; echo stored > a.tally; md5sum a.tally | md5sum -c"
        )
        assert (io.exit_code, await io.stdout_str()) == (0, "a.tally: OK\n")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_long_list_is_checked_in_its_order():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC)
    try:
        io = await ws.shell(
            "cd /data; for i in $(seq 150); do echo $i > f$i; done;"
            " for i in $(seq 150); do md5sum f$i; done > s;"
            " rm f70; echo changed > f140; md5sum -c s"
        )
        assert io.exit_code == 1
        said = {70: "FAILED open or read", 140: "FAILED"}
        assert await io.stdout_str() == "".join(
            f"f{i}: {said.get(i, 'OK')}\n" for i in range(1, 151)
        )
        assert await io.stderr_str() == (
            "md5sum: f70: No such file or directory\n"
            "md5sum: WARNING: 1 listed file could not be read\n"
            "md5sum: WARNING: 1 computed checksum did NOT match\n"
        )
    finally:
        await ws.close()
