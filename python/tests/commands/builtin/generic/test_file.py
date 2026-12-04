import pytest

from mirage.commands.builtin.constants import (
    FILE_HEADER_BYTES,
    FILE_TAIL_BYTES,
)
from mirage.commands.builtin.generic.file import file_generic
from mirage.commands.config import Context
from mirage.types import ContentType, FileStat, FileType, MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.fault_ram import FaultRAM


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
    chunk = b"x" * (4 * 1024 * 1024)

    async def stream(path):
        for n in range(10):
            pulled.append(n)
            yield b"%PDF-1.4\n" if n == 0 else chunk

    out, _ = await file_generic(
        [_spec("/x")], [], Context(), stream, _big_stat
    )
    assert out == b"/x: PDF document, version 1.4\n"
    assert len(pulled) == 3


@pytest.mark.asyncio
async def test_file_asks_a_ranged_read_for_the_header():
    asked: list[tuple[int, int]] = []

    async def read_range(path, *, offset, size):
        asked.append((offset, size))
        yield (
            b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x02\x08\x06\0\0\0"
        )

    out, _ = await file_generic(
        [_spec("/x")], [], Context(), _unstreamed, _big_stat, read_range
    )
    assert out == (
        b"/x: PNG image data, 1 x 2, 8-bit/color RGBA, non-interlaced\n"
    )
    assert asked == [(0, FILE_HEADER_BYTES)]


@pytest.mark.asyncio
async def test_file_reads_the_end_of_a_longer_file():
    # A gzip member keeps its length in its last bytes, past what file
    # reads from the start.
    size = FILE_HEADER_BYTES + 1000
    asked: list[tuple[int, int]] = []

    async def longer(path):
        return FileStat(name="x", size=size, type=FileType.FILE)

    async def read_range(path, *, offset, size):
        asked.append((offset, size))
        if offset == 0:
            yield b"\x1f\x8b\x08\0\0\0\0\0\0\x03"
        else:
            yield b"\0" * 18 + b"\x01\x02\x03\x04"

    out, _ = await file_generic(
        [_spec("/x")], [], Context(), _unstreamed, longer, read_range
    )
    assert out == (
        b"/x: gzip compressed data, from Unix, "
        b"original size modulo 2^32 67305985\n"
    )
    assert asked == [
        (0, FILE_HEADER_BYTES),
        (size - FILE_TAIL_BYTES, FILE_TAIL_BYTES),
    ]


def test_file_b(env):
    env.create_file("f.txt", b"hello world\n")
    result = env.run("file -b /data/f.txt")
    assert ":" not in result.strip()


def test_file_i(env):
    env.create_file("f.txt", b"hello world\n")
    result = env.run("file -i /data/f.txt")
    assert "text/" in result or "application/" in result


GNU_FILE_REFUSALS = [
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; file f; echo rc=$?",
        "f: regular file, no read permission\nrc=0\n",
        "",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; file -i f; echo rc=$?",
        "f: regular file, no read permission\nrc=0\n",
        "",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; file -bi f; echo rc=$?",
        "regular file, no read permission\nrc=0\n",
        "",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        ": > f; file f; echo rc=$?",
        "f: empty\nrc=0\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_FILE_REFUSALS
)
async def test_file_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from file 5.46 (debian:stable-slim) run as an unprivileged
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


# Outputs from file 5.46 (debian:stable-slim), each line in a fresh
# directory, for what mirage says as file does: a name it cannot open is
# that name's line, names pad to the longest, the layout options, then
# what a file is by its bytes: the encoding and line notes of text, the
# text formats and scripts, and the binary formats with their details.
GNU_FILE = [
    (
        "printf 'a\\n' > f; file missing; echo rc=$?",
        "missing: cannot open `missing' (No such file or directory)\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; file -b missing; echo rc=$?",
        "cannot open `missing' (No such file or directory)\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; file -i missing; echo rc=$?",
        "missing: cannot open `missing' (No such file or directory)\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; file -E missing; echo rc=$?",
        "missing: ERROR: cannot stat `missing' (No such file or directory)\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; file d/missing; echo rc=$?",
        "d/missing: cannot open `d/missing' (No such file or directory)\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; file f/x; echo rc=$?",
        "f/x: cannot open `f/x' (Not a directory)\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; file -bi missing f; echo rc=$?",
        "cannot open `missing' (No such file or directory)\n"
        "text/plain; charset=us-ascii\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; file --mime-type missing; echo rc=$?",
        "missing: cannot open `missing' (No such file or directory)\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; file -s missing; echo rc=$?",
        "missing: cannot open `missing' (No such file or directory)\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; file -L missing; echo rc=$?",
        "missing: cannot open `missing' (No such file or directory)\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; ln -s missing l; file l; echo rc=$?",
        "l: broken symbolic link to missing\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; ln -s missing l; file -L l; echo rc=$?",
        "l: cannot open `l' (No such file or directory)\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; file ''; echo rc=$?",
        "cannot open `' (No such file or directory)\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; file -0 missing f | od -c | head -3; echo rc=$?",
        "0000000   m   i   s   s   i   n   g  \\0   :       c   a   n   n   o   t\n"
        "0000020       o   p   e   n       `   m   i   s   s   i   n   g   '    \n"
        "0000040   (   N   o       s   u   c   h       f   i   l   e       o   r\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > a; file a; file -i a",
        "a: ASCII text\na: text/plain; charset=us-ascii\n",
        "",
        0,
    ),
    (
        "printf 'h\\303\\251llo\\n' > a; file -b a; file -bi a",
        "Unicode text, UTF-8 text\ntext/plain; charset=utf-8\n",
        "",
        0,
    ),
    (
        "printf 'a\\r\\nb\\rc\\n\\205' > a; file -b a",
        "ASCII text, with CRLF, CR, LF, NEL line terminators\n",
        "",
        0,
    ),
    (
        "printf 'no newline' > a; file -b a",
        "ASCII text, with no line terminators\n",
        "",
        0,
    ),
    (
        "printf 'a\\033x\\bq\\n' > a; file -b a",
        "ASCII text, with escape sequences, with overstriking\n",
        "",
        0,
    ),
    (
        "head -c 301 /dev/zero | tr '\\0' a > a; echo >> a; file -b a",
        "ASCII text, with very long lines (301)\n",
        "",
        0,
    ),
    (
        "printf 'caf\\351\\n' > a; file -b a; file -bi a",
        "ISO-8859 text\ntext/plain; charset=iso-8859-1\n",
        "",
        0,
    ),
    (
        "printf 'x\\200y\\n' > a; file -b a; file -bi a",
        "Non-ISO extended-ASCII text\ntext/plain; charset=unknown-8bit\n",
        "",
        0,
    ),
    (
        "printf '\\357\\273\\277hi\\n' > a; file -b a",
        "Unicode text, UTF-8 (with BOM) text\n",
        "",
        0,
    ),
    (
        "printf '\\377\\376h\\000i\\000\\n\\000' > a; file -b a; file -bi a",
        "Unicode text, UTF-16, little-endian text\n"
        "text/plain; charset=utf-16le\n",
        "",
        0,
    ),
    (
        "printf '\\377\\376\\000\\000h\\000\\000\\000' > a; file -b a",
        "Unicode text, UTF-32, little-endian\n",
        "",
        0,
    ),
    (
        "printf 'ab\\000' > a; file -b a; file -bi a",
        "ASCII text, with no line terminators\ntext/plain; charset=binary\n",
        "",
        0,
    ),
    (
        "printf 'abcdefghi\\000' > a; file -b a",
        "data\n",
        "",
        0,
    ),
    (
        "printf 'a' > a; file -b a; file -bi a",
        "very short file (no magic)\n"
        "application/octet-stream; charset=binary\n",
        "",
        0,
    ),
    (
        "printf '\\000\\001\\002' > a; file -b a; file -bi a",
        "data\napplication/octet-stream; charset=binary\n",
        "",
        0,
    ),
    (
        "printf '{\"a\": 1}\\n' > a; file -b a; file -bi a",
        "JSON text data\napplication/json; charset=us-ascii\n",
        "",
        0,
    ),
    (
        'printf \'{"a":1}\\n{"b":2}\\n\' > a; file -b a; file -bi a',
        "New Line Delimited JSON text data\n"
        "application/x-ndjson; charset=us-ascii\n",
        "",
        0,
    ),
    (
        "printf '{\"a\":1,}' > a; file -b a",
        "JSON text data\n",
        "",
        0,
    ),
    (
        'printf \'{"a":"x\\001y"}\\n\' > a; file -bi a',
        "application/json; charset=binary\n",
        "",
        0,
    ),
    (
        "printf 'a,b,c\\n1,2,3\\n' > a; file -b a; file -bi a",
        "CSV ASCII text\ntext/csv; charset=us-ascii\n",
        "",
        0,
    ),
    (
        "printf 'a,b\\n1,2\\n3,4\\n' > a; file -b a",
        "ASCII text\n",
        "",
        0,
    ),
    (
        "printf '#!/bin/sh\\necho hi\\n' > s; file -b s; file -bi s",
        "POSIX shell script, ASCII text executable\n"
        "text/x-shellscript; charset=us-ascii\n",
        "",
        0,
    ),
    (
        "printf '#!/usr/bin/env python3\\nprint(1)\\n' > s; "
        "file -b s; "
        "file -bi s",
        "Python script, ASCII text executable\n"
        "text/x-script.python; charset=us-ascii\n",
        "",
        0,
    ),
    (
        "printf '#!/usr/bin/env node\\nx\\n' > s; file -b s",
        "Node.js script executable, ASCII text\n",
        "",
        0,
    ),
    (
        "printf '#!/usr/bin/perl\\nx\\n' > s; file -b s; file -bi s",
        "Perl script text executable\ntext/x-perl; charset=us-ascii\n",
        "",
        0,
    ),
    (
        "printf '#!/opt/thing -x\\nx\\n' > s; file -b s; file -bi s",
        "a /opt/thing -x script, ASCII text executable\n"
        "text/plain; charset=us-ascii\n",
        "",
        0,
    ),
    (
        "printf '#!/bin/sh\\n\\001\\n' > s; file -b s; file -bi s",
        "POSIX shell script executable (binary data)\n"
        "text/x-shellscript; charset=binary\n",
        "",
        0,
    ),
    (
        "printf '<html><body>x</body></html>\\n' > a; file -b a; file -bi a",
        "HTML document, ASCII text\ntext/html; charset=us-ascii\n",
        "",
        0,
    ),
    (
        "printf '<?xml version=\"1.0\"?>\\n<a/>\\n' > a; "
        "file -b a; "
        "file -bi a",
        "XML 1.0 document, ASCII text\ntext/xml; charset=us-ascii\n",
        "",
        0,
    ),
    (
        "printf '<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>\\n' > a; "
        "file -b a; "
        "file -bi a",
        "SVG Scalable Vector Graphics image, ASCII text\n"
        "image/svg+xml; charset=us-ascii\n",
        "",
        0,
    ),
    (
        "printf '#include <stdio.h>\\nint main(){}\\n' > a; "
        "file -b a; "
        "file -bi a",
        "C source, ASCII text\ntext/x-c; charset=us-ascii\n",
        "",
        0,
    ),
    (
        "printf 'namespace a {\\n}\\n' > a; file -b a; file -bi a",
        "C++ source, ASCII text\ntext/x-c++; charset=us-ascii\n",
        "",
        0,
    ),
    (
        "printf 'def f(x):\\n  return x\\n' > a; file -b a",
        "Python script, ASCII text executable\n",
        "",
        0,
    ),
    (
        "printf 'import os\\n' > a; file -b a",
        "ASCII text\n",
        "",
        0,
    ),
    (
        "printf 'all:\\n\\techo x\\n' > a; file -b a; file -bi a",
        "makefile script, ASCII text\ntext/x-makefile; charset=us-ascii\n",
        "",
        0,
    ),
    (
        "printf -- '--- a\\n+++ b\\n@@ -1 +1 @@\\n-x\\n+y\\n' > a; "
        "file -b a; "
        "file -bi a",
        "unified diff output, ASCII text\ntext/x-diff; charset=us-ascii\n",
        "",
        0,
    ),
    (
        "printf '\\\\documentclass{article}\\n' > a; file -b a; file -bi a",
        "LaTeX 2e document, ASCII text\ntext/x-tex; charset=us-ascii\n",
        "",
        0,
    ),
    (
        "printf '.TH X 1\\n' > a; file -b a",
        "troff or preprocessor input, ASCII text\n",
        "",
        0,
    ),
    (
        "printf '<?php\\necho 1;\\n' > a; file -b a",
        "PHP script, ASCII text\n",
        "",
        0,
    ),
    (
        "printf -- '-----BEGIN CERTIFICATE-----\\nAAAA\\n-----END "
        "CERTIFICATE-----\\n' > a; "
        "file -b a; "
        "file -bi a",
        "PEM certificate\napplication/x-pem-file; charset=us-ascii\n",
        "",
        0,
    ),
    (
        "printf 'ssh-ed25519 AAAA x@y\\n' > a; file -b a",
        "OpenSSH ED25519 public key\n",
        "",
        0,
    ),
    (
        "printf '%%!PS-Adobe-3.0\\n' > a; file -b a",
        "PostScript document text conforming DSC level 3.0\n",
        "",
        0,
    ),
    (
        "printf '{\\\\rtf1\\\\ansi\\n' > a; file -b a",
        "Rich Text Format data, version 1, ANSI\n",
        "",
        0,
    ),
    (
        "printf 'From: a@b\\nSubject: x\\n\\nbody\\n' > a; "
        "file -b a; "
        "file -bi a",
        "news or mail, ASCII text\nmessage/rfc822; charset=us-ascii\n",
        "",
        0,
    ),
    (
        "printf 'BEGIN:VCALENDAR\\r\\nVERSION:2.0\\r\\n' > a; file -b a",
        "iCalendar calendar file\n",
        "",
        0,
    ),
    (
        "printf '%%PDF-1.4\\n<< /Type /Pages /Count 3 >>\\n' > a; "
        "file -b a; "
        "file -bi a",
        "PDF document, version 1.4, 3 page(s)\n"
        "application/pdf; charset=us-ascii\n",
        "",
        0,
    ),
    (
        "printf "
        "'\\211PNG\\r\\n\\032\\n\\000\\000\\000\\rIHDR\\000\\000\\000\\001\\000\\000"
        "\\000\\002\\010\\006\\000\\000\\000' > p; "
        "file -b p; "
        "file -bi p",
        "PNG image data, 1 x 2, 8-bit/color RGBA, non-interlaced\n"
        "image/png; charset=binary\n",
        "",
        0,
    ),
    (
        "printf 'GIF89a\\001\\000\\002\\000' > g; file -b g; file -bi g",
        "GIF image data, version 89a, 1 x 2\nimage/gif; charset=binary\n",
        "",
        0,
    ),
    (
        "printf "
        "'\\377\\330\\377\\340\\000\\020JFIF\\000\\001\\001\\000\\000\\001\\000\\001"
        "\\000\\000\\377\\300\\000\\021\\010\\000\\002\\000\\003\\003\\001\\042\\000' "
        "> j; "
        "file -b j; "
        "file -bi j",
        "JPEG image data, JFIF standard 1.01, aspect ratio, density 1x1, segment "
        "length 16, baseline, precision 8, 3x2, components 3\n"
        "image/jpeg; charset=binary\n",
        "",
        0,
    ),
    (
        "printf "
        "'RIFF\\044\\000\\000\\000WEBPVP8X\\012\\000\\000\\000\\020\\000\\000\\000"
        "\\002\\000\\000\\003\\000\\000' > w; "
        "file -b w; "
        "file -bi w",
        "RIFF (little-endian) data, Web/P image, with alpha, 2+1x3+1\n"
        "image/webp; charset=binary\n",
        "",
        0,
    ),
    (
        "printf "
        "'II*\\000\\010\\000\\000\\000\\001\\000\\000\\001\\003\\000\\001\\000\\000"
        "\\000\\020\\000\\000\\000' > t; "
        "file -b t",
        "TIFF image data, little-endian, direntries=1, width=16\n",
        "",
        0,
    ),
    (
        "printf hi | gzip > z.gz; file -b z.gz; file -bi z.gz",
        "gzip compressed data, from Unix, original size modulo 2^32 2\n"
        "application/gzip; charset=binary\n",
        "",
        0,
    ),
    (
        "printf hi > f; "
        "touch -d '2020-01-02 03:04:05' f; "
        "gzip f; "
        "file -b f.gz",
        'gzip compressed data, was "f", last modified: Thu Jan  2 03:04:05 2020, from '
        "Unix, original size modulo 2^32 2\n",
        "",
        0,
    ),
    (
        "printf hi | bzip2 > z.bz2; file -b z.bz2; file -bi z.bz2",
        "bzip2 compressed data, block size = 900k\n"
        "application/x-bzip2; charset=binary\n",
        "",
        0,
    ),
    (
        "printf hi | xz > z.xz; file -b z.xz; file -bi z.xz",
        "XZ compressed data, checksum CRC64\n"
        "application/x-xz; charset=binary\n",
        "",
        0,
    ),
    (
        "printf '(\\265/\\375\\004\\000' > a; file -b a",
        "Zstandard compressed data (v0.8+), Dictionary ID: None\n",
        "",
        0,
    ),
    (
        "printf '7z\\274\\257\\047\\034\\000\\004' > a; file -b a",
        "7-zip archive data, version 0.4\n",
        "",
        0,
    ),
    (
        "printf "
        "'PK\\005\\006\\000\\000\\000\\000\\000\\000\\000\\000\\000\\000\\000\\000"
        "\\000\\000\\000\\000\\000\\000' > a; "
        "file -b a; "
        "file -bi a",
        "Zip archive data (empty)\napplication/zip; charset=binary\n",
        "",
        0,
    ),
    (
        "printf '\\000asm\\001\\000\\000\\000' > a; file -b a; file -bi a",
        "WebAssembly (wasm) binary module version 0x1 (MVP)\n"
        "application/wasm; charset=binary\n",
        "",
        0,
    ),
    (
        "printf '\\312\\376\\272\\276\\000\\000\\000\\064' > a; file -b a",
        "compiled Java class data, version 52.0 (Java 1.8)\n",
        "",
        0,
    ),
    (
        "printf 'PAR1x' > a; file -b a; file -bi a",
        "Apache Parquet\ntext/plain; charset=us-ascii\n",
        "",
        0,
    ),
    (
        "printf '!<arch>\\n' > a; file -b a",
        "current ar archive\n",
        "",
        0,
    ),
    (
        "printf "
        "'\\177ELF\\002\\001\\001\\000\\000\\000\\000\\000\\000\\000\\000\\000\\002"
        "\\000\\076\\000\\001\\000\\000\\000' > a; "
        "file -b a; "
        "file -bi a",
        "ELF 64-bit LSB executable, x86-64, version 1 (SYSV)\n"
        "application/x-executable; charset=binary\n",
        "",
        0,
    ),
    (
        "printf 'SQLite format "
        "3\\000\\020\\000\\001\\001\\000\\100\\040\\040\\000\\000\\000\\001\\000"
        "\\000\\000\\002\\000\\000\\000\\000\\000\\000\\000\\000\\000\\000\\000\\001"
        "\\000\\000\\000\\004\\000\\000\\000\\000\\000\\000\\000\\000\\000\\000\\000"
        "\\001\\000\\000\\000\\000\\000\\000\\000\\000\\000\\000\\000\\000\\000\\000"
        "\\000\\000\\000\\000\\000\\000\\000\\000\\000\\000\\000\\000\\000\\000\\000"
        "\\000\\000\\000\\000\\000\\000\\000\\000\\000\\001\\000\\056\\160\\161' > a; "
        "file -b a",
        "SQLite 3.x database, last written using SQLite version 256, file counter 1, "
        "database pages 2, cookie 0x1, schema 4, UTF-8, version-valid-for 0\n",
        "",
        0,
    ),
    (
        "mkdir d; file d; file -i d",
        "d: directory\nd: inode/directory; charset=binary\n",
        "",
        0,
    ),
    (
        "ln -s missing l; file -i l",
        "l: inode/symlink\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; ln -s f l; file -i l; file -L l",
        "l: inode/symlink; charset=binary\nl: ASCII text\n",
        "",
        0,
    ),
    (
        "printf 'one\\n' > a; "
        "printf '{}' > bb; "
        "file a bb; "
        "file -N a bb; "
        "file -F ' -' a bb",
        "a:  ASCII text\n"
        "bb: JSON text data\n"
        "a: ASCII text\n"
        "bb: JSON text data\n"
        "a -  ASCII text\n"
        "bb - JSON text data\n",
        "",
        0,
    ),
    (
        "printf 'one\\n' > a; file --mime-type a; file --mime-encoding a",
        "a: text/plain\na: us-ascii\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_FILE)
async def test_file_answers_as_gnu_does(line, stdout, stderr, status):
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


GNU_STDIN_LINKS = [
    (
        "file /dev/stdin; echo rc=$?",
        "/dev/stdin: symbolic link to /proc/self/fd/0\nrc=0\n",
        "",
        0,
    ),
    (
        "file /dev/fd/0 < /dev/null; echo rc=$?",
        "/dev/fd/0: symbolic link to /dev/null\nrc=0\n",
        "",
        0,
    ),
    (
        "echo hi > f; file /dev/fd/0 < f; echo rc=$?",
        "/dev/fd/0: symbolic link to /data/f\nrc=0\n",
        "",
        0,
    ),
    (
        "file /dev/fd/0 <&-; echo rc=$?",
        "/dev/fd/0: cannot open `/dev/fd/0' (No such file or directory)\nrc=0\n",
        "",
        0,
    ),
    (
        "file -i - < /dev/null",
        "/dev/stdin: application/x-empty; charset=binary\n",
        "",
        0,
    ),
    (
        ": > e; file -i - < e",
        "/dev/stdin: application/x-empty; charset=binary\n",
        "",
        0,
    ),
    (
        ": > e; file -Li /dev/stdin < e",
        "/dev/stdin: inode/x-empty; charset=binary\n",
        "",
        0,
    ),
    (
        ": > e; file -Lsi /dev/stdin < e",
        "/dev/stdin: application/x-empty; charset=binary\n",
        "",
        0,
    ),
    (
        ": > e; file -si e; file -i e",
        "e: application/x-empty; charset=binary\ne: inode/x-empty; charset=binary\n",
        "",
        0,
    ),
    (
        "printf abc > f; file /dev/null f",
        "/dev/null: character special (1/3)\nf:         ASCII text, with no line "
        "terminators\n",
        "",
        0,
    ),
    (
        "printf abc > f; file f /dev/null",
        "f:         ASCII text, with no line terminators\n/dev/null: character "
        "special (1/3)\n",
        "",
        0,
    ),
    (
        "printf hello | file -s /dev/stdin",
        "/dev/stdin: symbolic link to /proc/self/fd/0\n",
        "",
        0,
    ),
    (
        "printf hello | file -Ls /dev/stdin; echo rc=$?",
        "/dev/stdin: ERROR: (null)\nrc=1\n",
        "",
        0,
    ),
    (
        "printf hello > f; file -Ls /dev/stdin < f",
        "/dev/stdin: ASCII text, with no line terminators\n",
        "",
        0,
    ),
    (
        "file -s /dev/null",
        "/dev/null: empty\n",
        "",
        0,
    ),
    (
        "file -si /dev/null",
        "/dev/null: application/x-empty; charset=binary\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"), GNU_STDIN_LINKS
)
async def test_file_sees_the_stdin_names_as_linux_links(
    line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
    # fresh directory: /dev/stdin is root's link to /proc/self/fd/0, and
    # /dev/fd/0 the owner's link to what the descriptor has open, gone
    # with none open.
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
