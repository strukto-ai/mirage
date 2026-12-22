import gzip

import pytest

from mirage.commands.builtin.generic.decompress import (
    decompress_inputs,
    gzip_ratio,
    gzip_suffix,
    list_inputs,
    suffix_refusal,
    walked,
)
from mirage.io.types import materialize
from mirage.types import FileStat, FileType, MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.fault_ram import FaultRAM

HELLO = gzip.compress(b"hello", mtime=0)


def _files(files: dict[str, bytes]):
    reads: list[str] = []

    async def read(path):
        reads.append(path.virtual)
        if path.virtual.endswith("/dir"):
            raise IsADirectoryError(path.virtual)
        if path.virtual not in files:
            raise FileNotFoundError(path.virtual)
        return files[path.virtual]

    async def write(path, data):
        files[path.virtual] = data

    async def unlink(path):
        del files[path.virtual]

    async def stat(path):
        if path.virtual not in files:
            raise FileNotFoundError(path.virtual)
        return FileStat(name=path.virtual, type=FileType.FILE)

    return reads, dict(read=read, write=write, unlink=unlink, stat=stat)


def _typed(virtual: str, typed: str) -> PathSpec:
    return PathSpec(
        virtual=virtual,
        directory=virtual[: virtual.rfind("/") + 1],
        vfs_path=virtual.strip("/"),
        raw_path=typed,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("suffix", [None, b"x", b"\x1f"])
async def test_fatal_input_never_reads_later_operands_or_stdin(suffix):
    reads = []

    async def read(path):
        reads.append(path.virtual)
        return b"" if suffix is None else gzip.compress(b"hello") + suffix

    async def stdin():
        reads.append("stdin")
        yield gzip.compress(b"hello")

    paths = [
        PathSpec.from_str_path(p) for p in ("/a/bad.gz", "/b/missing.gz", "-")
    ]
    body, io = await decompress_inputs(
        paths, read=read, stdin=stdin(), to_stdout=True
    )
    assert await materialize(body) == (b"" if suffix is None else b"hello")
    assert reads == ["/a/bad.gz"]
    assert io.exit_code == 1
    assert io.stderr == b"\ngzip: /a/bad.gz: unexpected end of file\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "suffix,tried,shown",
    [
        (".gz", ["/d/x", "/d/x.gz", "/d/x.z", "/d/x-z", "/d/x.Z"], "x.gz"),
        (
            ".y",
            ["/d/x", "/d/x.y", "/d/x.gz", "/d/x.z", "/d/x-z", "/d/x.Z"],
            "x.y",
        ),
    ],
)
async def test_a_missing_name_is_retried_with_each_suffix(
    suffix, tried, shown
):
    # gzip 1.13 opens the name, then the name with each suffix, and
    # names the -S one when every open misses.
    reads, ops = _files({})
    body, io = await decompress_inputs(
        [_typed("/d/x", "x")], to_stdout=True, suffix=suffix, **ops
    )
    assert await materialize(body) == b""
    assert reads == tried
    assert (io.exit_code, io.stderr) == (
        1,
        f"gzip: {shown}: No such file or directory\n".encode(),
    )


@pytest.mark.asyncio
async def test_a_name_with_a_known_suffix_is_not_retried():
    reads, ops = _files({})
    _, io = await decompress_inputs([_typed("/d/x.GZ", "x.GZ")], **ops)
    assert reads == ["/d/x.GZ"]
    assert io.stderr == b"gzip: x.GZ: No such file or directory\n"


@pytest.mark.asyncio
async def test_the_empty_name_tries_the_suffixes_themselves():
    reads, ops = _files({})
    empty = PathSpec(
        virtual="/d",
        directory="/",
        vfs_path="d",
        raw_path="",
        walk_error="ENOENT",
    )

    async def read(path):
        reads.append(path.raw_path)
        raise FileNotFoundError(path.virtual)

    ops["read"] = read
    _, io = await decompress_inputs([empty], **ops)
    assert reads == ["", ".gz", ".z", "-z", ".Z"]
    assert io.stderr == b"gzip: .gz: No such file or directory\n"


@pytest.mark.asyncio
async def test_quiet_silences_a_directory_warning_but_keeps_exit_2():
    _, ops = _files({})
    body, io = await decompress_inputs(
        [PathSpec.from_str_path("/d/dir")], to_stdout=True, quiet=True, **ops
    )
    assert await materialize(body) == b""
    assert (io.stderr, io.exit_code) == (None, 2)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "data,out",
    [
        (b"\x1f", b"\x1f"),
        (HELLO + b"\0\0", b"hello\0\0"),
    ],
)
async def test_force_copies_what_is_not_gzip_to_stdout(data, out):
    _, ops = _files({"/d/f": data})
    body, io = await decompress_inputs(
        [PathSpec.from_str_path("/d/f")], to_stdout=True, force=True, **ops
    )
    assert (await materialize(body), io.exit_code, io.stderr) == (out, 0, None)


@pytest.mark.asyncio
@pytest.mark.parametrize("suffix", ["", "." + "a" * 30])
async def test_an_unusable_suffix_is_refused_before_any_input(suffix):
    reads, ops = _files({"/d/x.gz": HELLO})
    _, io = await decompress_inputs(
        [PathSpec.from_str_path("/d/x.gz")], suffix=suffix, **ops
    )
    assert reads == []
    assert (io.exit_code, io.stderr) == (
        1,
        f"gzip: invalid suffix '{suffix}'\n".encode(),
    )


@pytest.mark.parametrize(
    "name,suffix,found",
    [
        ("a.GZ", ".gz", ".GZ"),
        ("a.Tgz", ".gz", ".Tgz"),
        ("a_z", ".gz", "_z"),
        (".gz", ".gz", None),
        ("a.xy", ".XY", ".xy"),
    ],
)
def test_gzip_suffix_reads_gzips_suffix_table(name, suffix, found):
    assert gzip_suffix(name, suffix) == found


@pytest.mark.parametrize(
    "suffix,refused",
    [
        ("." + "a" * 29, False),
        ("." + "a" * 30, True),
    ],
)
def test_suffix_refusal_takes_one_to_thirty_bytes(suffix, refused):
    assert (suffix_refusal(suffix) is not None) is refused


@pytest.mark.parametrize(
    "size,compressed,header,shown",
    [
        (18, 41, 24, "  5.6%"),
        (400, 351, 0, " 12.2%"),
        (400, 349, 0, " 12.8%"),
        (0, 22, 20, "  0.0%"),
        (1, 23, 20, "-200.0%"),
    ],
)
def test_the_ratio_rounds_a_tie_to_even_as_printf_does(
    size, compressed, header, shown
):
    """12.25% is a tie printf's %.1f rounds to even, 12.75% the other
    way; empty data saves nothing."""
    assert gzip_ratio(size, compressed, header) == shown


@pytest.mark.asyncio
async def test_a_listing_totals_only_once_a_row_was_printed():
    """The head and totals come only with a row; a failed input tried
    last leaves its header bytes out of the totals' ratio."""
    _, ops = _files({"/d/a.gz": HELLO, "/d/bad.gz": b"junk"})
    del ops["write"], ops["unlink"]
    bad = PathSpec.from_str_path("/d/bad.gz")
    out, io = await list_inputs([bad, bad], **ops)
    assert (out, io.exit_code) == (b"", 1)
    out, io = await list_inputs(
        [PathSpec.from_str_path("/d/a.gz"), bad], **ops
    )
    rows = out.decode().splitlines()
    assert rows[1].split() == ["25", "5", "-40.0%", "/d/a"]
    assert rows[2].split() == ["25", "5", "-400.0%", "(totals)"]
    assert io.stderr == b"\ngzip: /d/bad.gz: not in gzip format\n"


@pytest.mark.asyncio
async def test_gzip_list_checks_the_compressed_body_and_trailer():
    archive = gzip.compress(b"a" * (1024 * 1024), compresslevel=0, mtime=0)
    damaged = bytearray(archive)
    middle = damaged.index(b"a", len(damaged) // 2)
    damaged[middle] = ord("b")
    ram = RAMVFS()
    ws = Workspace({"/data": ram}, mode=MountMode.WRITE)
    try:
        await ram.write(PathSpec.from_str_path("/good.gz"), archive)
        good = await ws.shell("gzip -l /data/good.gz")
        assert good.exit_code == 0
        assert await good.stderr_str() == ""
        assert (await good.stdout_str()).splitlines()[1].split() == [
            str(len(archive)),
            "1048576",
            "-0.0%",
            "/data/good",
        ]
        for name, data, reason in [
            (
                "damaged.gz",
                bytes(damaged),
                "invalid compressed data--crc error",
            ),
            ("truncated.gz", archive[:-4], "unexpected end of file"),
        ]:
            await ram.write(PathSpec.from_str_path(f"/{name}"), data)
            result = await ws.shell(f"gzip -l /data/{name}")
            assert result.exit_code == 1
            assert await result.stdout_str() == ""
            assert (
                await result.stderr_str()
                == f"\ngzip: /data/{name}: {reason}\n"
            )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_gzip_list_uses_the_last_members_size_on_files_and_stdin():
    archive = HELLO + gzip.compress(b"x", mtime=0)
    ram = RAMVFS()
    ws = Workspace({"/data": ram}, mode=MountMode.WRITE)
    try:
        await ram.write(PathSpec.from_str_path("/concat.gz"), archive)
        for line, name in [
            ("gzip -l /data/concat.gz", "/data/concat"),
            ("cat /data/concat.gz | gzip -l", "stdout"),
        ]:
            result = await ws.shell(line)
            assert result.exit_code == 0
            assert await result.stderr_str() == ""
            assert (await result.stdout_str()).splitlines()[1].split() == [
                "46",
                "1",
                "-4500.0%",
                name,
            ]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_name_restores_the_stored_name_and_time():
    stored = gzip.compress(b"hi\n", mtime=946684740)
    named = stored[:3] + b"\x08" + stored[4:10] + b"orig.txt\0" + stored[10:]
    _, ops = _files({"/d/x.gz": named})
    attrs = []

    async def set_attrs(path, fields):
        attrs.append((path.virtual, fields))

    _, io = await decompress_inputs(
        [PathSpec.from_str_path("/d/x.gz")],
        restore=True,
        verbose=True,
        set_attrs=set_attrs,
        **ops,
    )
    assert io.exit_code == 0
    assert attrs == [("/d/orig.txt", {"mtime": "1999-12-31T23:59:00Z"})]
    assert io.stderr.startswith(b"/d/x.gz:\t") and io.stderr.endswith(
        b"-- replaced with /d/orig.txt\n"
    )


GNU_DECOMPRESS = [
    (
        "printf 'hello\\n' > f; "
        "gzip f; "
        "gunzip -v f.gz 2>&1 | sed 's/[0-9.]*%/N%/'; "
        "cat f",
        "f.gz:\t-N% -- replaced with f\nhello\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; "
        "gzip f; "
        "gunzip -l f.gz | tail -1 | awk '{print $1, $2, $4}'",
        "28 6 f\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip f; gunzip -t f.gz; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'not gzip\\n' > f.gz; gunzip f.gz; echo rc=$?",
        "rc=1\n",
        "\ngzip: f.gz: not in gzip format\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; gunzip f; echo rc=$?",
        "rc=2\n",
        "gzip: f: unknown suffix -- ignored\n",
        0,
    ),
    (
        "mkdir d; printf a > d/x; gzip d/x; gunzip d; echo rc=$?",
        "rc=2\n",
        "gzip: d is a directory -- ignored\n",
        0,
    ),
    (
        "mkdir -p d/e; printf a > d/e/x; gzip -r d; gunzip -r d; ls -R d",
        "d:\ne\n\nd/e:\nx\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip f; gunzip -c f.gz; ls",
        "hello\nf.gz\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip -k f; gunzip f.gz; echo rc=$?",
        "rc=2\n",
        "gzip: f already exists;\tnot overwritten\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip -k f; gunzip -f f.gz; echo rc=$?; cat f",
        "rc=0\nhello\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip -S .x f; gunzip -S .x f.x; cat f",
        "hello\n",
        "",
        0,
    ),
    (
        "gunzip nope.gz; echo rc=$?",
        "rc=1\n",
        "gzip: nope.gz: No such file or directory\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip f; zcat f.gz",
        "hello\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip -k f; gunzip -k f.gz 2>&1; ls",
        "gzip: f already exists;\tnot overwritten\nf\nf.gz\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; "
        "gzip f; "
        "printf 'x' >> f.gz; "
        "gunzip f.gz; "
        "echo rc=$?",
        "rc=1\n",
        "\ngzip: f.gz: unexpected end of file\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip f; mv f.gz f.tgz; gunzip f.tgz; ls",
        "f.tar\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip f; gunzip -q -t f.gz; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; bzip2 f; bunzip2 -v f.bz2 2>&1; cat f",
        "  f.bz2:   done\nhello\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; bzip2 f; bunzip2 -t f.bz2; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'nope' > f.bz2; bunzip2 f.bz2; echo rc=$?",
        "rc=2\n",
        "bunzip2: f.bz2 is not a bzip2 file.\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; bzip2 -k f; bunzip2 f.bz2; echo rc=$?",
        "rc=1\n",
        "bunzip2: Output file f already exists.\n",
        0,
    ),
    (
        "printf 'nope' > f.xz; unxz f.xz; echo rc=$?",
        "rc=1\n",
        "unxz: f.xz: File format not recognized\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; xz -k f; unxz f.xz; echo rc=$?",
        "rc=1\n",
        "unxz: f: File exists\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip f; gunzip -N f.gz; ls",
        "f\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; ln -s f l.gz; gunzip l.gz; echo rc=$?",
        "rc=1\n",
        "gzip: l.gz: Too many levels of symbolic links\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip f; gunzip -tv f.gz; echo rc=$?",
        "rc=0\n",
        "f.gz:\t OK\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip f; gunzip -tv < f.gz; echo rc=$?",
        "rc=0\n",
        " OK\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; "
        "gzip f; "
        "gunzip -v f.gz 2>&1 | sed 's/[0-9.-]*%/N%/'",
        "f.gz:\tN% -- replaced with f\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip -N f; mv f.gz g.gz; gunzip -N g.gz; ls",
        "f\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; "
        "touch -d '2000-01-02 03:04:05' f; "
        "gzip -N f; "
        "gunzip -N f.gz; "
        "TZ=UTC ls -l --time-style=+%F f | awk '{print $6, $7}'",
        "2000-01-02 f\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip -n f; mv f.gz g.gz; gunzip -N g.gz; ls",
        "g\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; "
        "gzip f; "
        "mv f.gz f.zz; "
        "gunzip -v f.zz; "
        "echo rc=$?",
        "rc=2\n",
        "gzip: f.zz: unknown suffix -- ignored\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip f; mv f.gz f; gunzip f; echo rc=$?; ls",
        "rc=2\nf\n",
        "gzip: f: unknown suffix -- ignored\n",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf a > d/e/x; "
        "gzip -r d; "
        "chmod 000 d/e 2>/dev/null; "
        "gunzip -r d; "
        "echo rc=$?; "
        "ls -R d",
        "rc=0\nd:\ne\n\nd/e:\nx\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip f; gunzip -lq f.gz | wc -l",
        "1\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; "
        "gzip f; "
        "printf 'garbage' >> f.gz; "
        "gunzip -t f.gz; "
        "echo rc=$?",
        "rc=2\n",
        "\ngzip: f.gz: decompression OK, trailing garbage ignored\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; "
        "gzip f; "
        "printf 'garbage' >> f.gz; "
        "gunzip -c f.gz; "
        "echo rc=$?",
        "hello\nrc=2\n",
        "\ngzip: f.gz: decompression OK, trailing garbage ignored\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; "
        "gzip f; "
        "head -c 20 f.gz > cut.gz; "
        "gunzip -c cut.gz; "
        "echo rc=$?",
        "hello\nrc=1\n",
        "\ngzip: cut.gz: unexpected end of file\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; "
        "gzip f; "
        "head -c 20 f.gz > cut.gz; "
        "gunzip cut.gz; "
        "echo rc=$?; "
        "ls",
        "rc=1\ncut.gz\nf.gz\n",
        "\ngzip: cut.gz: unexpected end of file\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; "
        "gzip f; "
        "head -c 20 f.gz > cut.gz; "
        "gunzip -t cut.gz; "
        "echo rc=$?",
        "rc=1\n",
        "\ngzip: cut.gz: unexpected end of file\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; "
        "gzip -c f > a.gz; "
        "gzip -c f >> a.gz; "
        "gunzip -c a.gz",
        "hello\nhello\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; "
        "gzip -c f > a.gz; "
        "gzip -c f >> a.gz; "
        "gunzip -l a.gz | awk 'NR==2{print $2}'",
        "6\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip f; gunzip -c f.gz - < f.gz",
        "hello\nhello\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip f; gunzip -f -c f.gz",
        "hello\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip f; cp f.gz g.gz; gunzip f.gz g.gz; ls",
        "f\ng\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; "
        "gzip f; "
        "printf 'x' > f; "
        "gunzip f.gz < /dev/null; "
        "echo rc=$?; "
        "cat f",
        "rc=2\nx",
        "gzip: f already exists;\tnot overwritten\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; "
        "gzip f; "
        "printf 'x' > f; "
        "gunzip -f f.gz; "
        "echo rc=$?; "
        "cat f",
        "rc=0\nhello\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; "
        "gzip f; "
        "ln -s f.gz l.gz; "
        "gunzip -f l.gz; "
        "echo rc=$?; "
        "ls",
        "rc=0\nf.gz\nl\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip f; gunzip -S .gz -c f.gz",
        "hello\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip f; gunzip --suffix=gz -c f.gz",
        "hello\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip f; gunzip -q f.gz.bogus; echo rc=$?",
        "rc=1\n",
        "gzip: f.gz.bogus.gz: No such file or directory\n",
        0,
    ),
    (
        "printf 'hello\\n' > f.tgz; gunzip f.tgz; echo rc=$?",
        "rc=1\n",
        "\ngzip: f.tgz: not in gzip format\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; "
        "gzip f; "
        "mv f.gz f.tgz; "
        "gunzip -v f.tgz 2>&1 | sed 's/[0-9.-]*%/N%/'; "
        "ls",
        "f.tgz:\tN% -- replaced with f.tar\nf.tar\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip f; mv f.gz f.taz; gunzip f.taz; ls",
        "f.tar\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip f; mv f.gz f.z; gunzip f.z; ls",
        "f\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip f; mv f.gz f-gz; gunzip f-gz; ls",
        "f\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; gzip f; mv f.gz f_z; gunzip f_z; ls",
        "f\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; bzip2 f; bunzip2 -tv f.bz2; echo rc=$?",
        "rc=0\n",
        "  f.bz2:   ok\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; "
        "bzip2 f; "
        "bunzip2 -c f.bz2 nope.bz2; "
        "echo rc=$?",
        "hello\nrc=1\n",
        "bunzip2: Can't open input file nope.bz2: No such file or directory.\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; bzip2 f; mv f.bz2 f.tbz2; bunzip2 f.tbz2; ls",
        "f.tar\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; "
        "bzip2 f; "
        "mv f.bz2 f.bogus; "
        "bunzip2 f.bogus; "
        "echo rc=$?; "
        "ls",
        "rc=0\nf.bogus.out\n",
        "bunzip2: Can't guess original name for f.bogus -- using f.bogus.out\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; "
        "bzip2 f; "
        "head -c 20 f.bz2 > cut.bz2; "
        "bunzip2 -t cut.bz2; "
        "echo rc=$?",
        "rc=2\n",
        "bunzip2: cut.bz2: file ends unexpectedly\n"
        "\n"
        "You can use the `bzip2recover' program to attempt to recover\n"
        "data from undamaged sections of corrupted files.\n"
        "\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; xz f; unxz -t f.xz; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; xz f; mv f.xz f.txz; unxz f.txz; ls",
        "f.tar\n",
        "",
        0,
    ),
    (
        "printf 'hello\\n' > f; "
        "xz f; "
        "mv f.xz f.bogus; "
        "unxz f.bogus; "
        "echo rc=$?",
        "rc=2\n",
        "unxz: f.bogus: Filename has an unknown suffix, skipping\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; "
        "xz f; "
        "head -c 20 f.xz > cut.xz; "
        "unxz -t cut.xz; "
        "echo rc=$?",
        "rc=1\n",
        "unxz: cut.xz: Unexpected end of input\n",
        0,
    ),
    (
        "printf 'hello\\n' > f; xz f; unxz -c f.xz nope.xz; echo rc=$?",
        "hello\nrc=1\n",
        "unxz: nope.xz: No such file or directory\n",
        0,
    ),
    (
        "printf a > x; gunzip -v x; echo rc=$?",
        "rc=2\n",
        "gzip: x: unknown suffix -- ignored\n",
        0,
    ),
    (
        "printf a > x; gunzip x; echo rc=$?",
        "rc=2\n",
        "gzip: x: unknown suffix -- ignored\n",
        0,
    ),
    (
        "printf a > f; gzip f; mv f.gz g.gz; gunzip -N g.gz; echo rc=$?; ls",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "printf a > f; gzip f; mv f.gz g.gz; gunzip -n g.gz; echo rc=$?; ls",
        "rc=0\ng\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "touch -d 2001-02-03 f; "
        "gzip f; "
        "gunzip -N f.gz; "
        "echo rc=$?; "
        "ls -l --time-style=+%F f | cut -d' ' -f6-",
        "rc=0\n2001-02-03 f\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "touch -d 2001-02-03 f; "
        "gzip f; "
        "touch -d 2005-01-01 f.gz; "
        "gunzip -n f.gz; "
        "echo rc=$?; "
        "ls -l --time-style=+%F f | cut -d' ' -f6-",
        "rc=0\n2005-01-01 f\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "gzip f; "
        "head -c 10 f.gz > g.gz; "
        "gunzip -c g.gz; "
        "echo rc=$?",
        "rc=1\n",
        "\ngzip: g.gz: unexpected end of file\n",
        0,
    ),
    (
        "printf a > f; "
        "gzip f; "
        "head -c 10 f.gz > g.gz; "
        "gunzip g.gz; "
        "echo rc=$?; "
        "ls",
        "rc=1\nf.gz\ng.gz\n",
        "\ngzip: g.gz: unexpected end of file\n",
        0,
    ),
    (
        "printf a > f; "
        "gzip f; "
        "head -c 10 f.gz > g.gz; "
        "gunzip -t g.gz; "
        "echo rc=$?",
        "rc=1\n",
        "\ngzip: g.gz: unexpected end of file\n",
        0,
    ),
    (
        "printf a > f; "
        "gzip f; "
        "printf junk >> f.gz; "
        "gunzip -c f.gz; "
        "echo rc=$?",
        "arc=2\n",
        "\ngzip: f.gz: decompression OK, trailing garbage ignored\n",
        0,
    ),
    (
        "printf a > f; "
        "gzip f; "
        "printf junk >> f.gz; "
        "gunzip -tv f.gz; "
        "echo rc=$?",
        "rc=2\n",
        "f.gz:\t\n"
        "gzip: f.gz: decompression OK, trailing garbage ignored\n"
        " OK\n",
        0,
    ),
    (
        "printf a > f; "
        "gzip f; "
        "gunzip -lv f.gz | sed 's/  *[0-9a-f]\\{8\\} .*:[0-9][0-9]  */ X /'; "
        "echo rc=$?",
        "method  crc     date  time           compressed        uncompressed  ratio "
        "uncompressed_name\n"
        "defla X 23                   1 -200.0% f\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "gzip -r d; "
        "gunzip -rv d 2>&1 | sed 's/[0-9.]*%/N%/'; "
        "echo rc=$?; "
        "ls d",
        "d/f.gz:\t-N% -- replaced with d/f\nrc=0\nf\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "gzip f; "
        "gunzip -S .gz -v f.gz 2>&1 | sed 's/[0-9.]*%/N%/'; "
        "echo rc=$?",
        "f.gz:\t-N% -- replaced with f\nrc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; gzip -S .z f; gunzip -S .z f.z; echo rc=$?; ls",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "printf a > f; gzip f; gunzip -S '' f.gz; echo rc=$?",
        "rc=1\n",
        "gzip: invalid suffix ''\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"), GNU_DECOMPRESS
)
async def test_decompress_answers_as_gzip_bzip2_and_xz_do(
    line, stdout, stderr, status
):
    # Outputs from gzip 1.13, bzip2 1.0.8 and xz 5.8.1 (debian:stable-slim),
    # each line in a fresh directory.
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


GNU_GUNZIP_REFUSALS = [
    (
        [
            ("write", "/d/f", "EACCES"),
            ("create", "/d/f", "EACCES"),
        ],
        "mkdir d; printf a | gzip > d/f.gz; gunzip d/f.gz; echo rc=$?; ls d",
        "rc=1\nf.gz\n",
        "\ngzip: d/f: Permission denied\n",
        0,
    ),
    (
        [
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
            ("stat", "/d/f.gz", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir d; "
        "printf a > d/f; "
        "gzip d/f; "
        "test -e .arm; "
        "gunzip -r d; "
        "echo rc=$?",
        "rc=1\n",
        "gzip: d: Permission denied\n",
        0,
    ),
    (
        [
            ("readdir", "/d/e", "EACCES"),
            ("read_tree", "/d/e", "EACCES"),
            ("stat", "/d/e/g.gz", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir -p d/e; "
        "printf a > d/f; "
        "printf b > d/e/g; "
        "gzip d/f d/e/g; "
        "test -e .arm; "
        "gunzip -r d; "
        "echo rc=$?; "
        "ls d",
        "rc=1\ne\nf\n",
        "gzip: d/e: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f.gz", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "printf a > f; gzip f; test -e .arm; gunzip -l f.gz; echo rc=$?",
        "rc=1\n",
        "gzip: f.gz: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f.gz", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "printf a > f; gzip f; test -e .arm; gunzip -t f.gz; echo rc=$?",
        "rc=1\n",
        "gzip: f.gz: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f.gz", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "printf a > f; gzip f; test -e .arm; gunzip -c f.gz; echo rc=$?",
        "rc=1\n",
        "gzip: f.gz: Permission denied\n",
        0,
    ),
    (
        [
            ("unlink", "/f.gz", "EACCES"),
            ("create", "/f", "EACCES"),
            ("write", "/f", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "printf a > f; gzip f; test -e .arm; gunzip f.gz; echo rc=$?; ls",
        "rc=1\nf.gz\n",
        "\ngzip: f: Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_GUNZIP_REFUSALS
)
async def test_gunzip_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from gzip 1.13 (debian:stable-slim) run as an unprivileged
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


# The walk alone: a mount this deep would spend the test on its listings.
@pytest.mark.asyncio
async def test_walked_goes_deeper_than_the_stack():
    leaf = "/deep" + "/d" * 1100

    async def stat(path):
        is_file = path.virtual == f"{leaf}/f"
        kind = FileType.FILE if is_file else FileType.DIRECTORY
        return FileStat(name=path.virtual, type=kind)

    async def readdir(path):
        below = "f" if path.virtual == leaf else "d"
        return [f"{path.virtual}/{below}"]

    said: list[str] = []
    found = [
        (path.virtual, below)
        async for path, below in walked(
            [PathSpec.from_str_path("/deep")],
            lambda line, code, warning: said.append(line),
            recursive=True,
            stat=stat,
            readdir=readdir,
        )
    ]
    assert found == [(f"{leaf}/f", True)]
    assert said == []
