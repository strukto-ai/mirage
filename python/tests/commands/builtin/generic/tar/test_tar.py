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
import gzip
import io
import tarfile

import pytest

from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.fault_ram import FaultRAM


def _tar(members: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tf:
        for name, data in members.items():
            info = tarfile.TarInfo(name=name)
            info.size = len(data)
            tf.addfile(info, io.BytesIO(data))
    return buf.getvalue()


OK = gzip.compress(_tar({"d/a.txt": b"hello\n", "d/b.txt": b"bee\n"}), mtime=0)


async def _shell(line: str, seed: dict[str, bytes]):
    ws = Workspace(
        {"/data": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE
    )
    for path, data in seed.items():
        await ws.shell(f"tee {path} > /dev/null", stdin=data)
    r = await ws.shell(line)
    return (
        r.exit_code,
        await r.materialize_stdout(),
        await r.materialize_stderr(),
    )


@pytest.mark.asyncio
async def test_lists_the_member_a_cut_short_stream_reaches():
    # The stream holds the first header and no data block: GNU lists the
    # member it reached, then stops there without its child's status
    # (tar 1.35, same bytes).
    r = await _shell("tar -tzf /data/cut.tgz", {"/data/cut.tgz": OK[:-40]})
    assert r == (
        2,
        b"d/a.txt\n",
        b"\ngzip: stdin: unexpected end of file\n"
        b"tar: Unexpected EOF in archive\n"
        b"tar: Error is not recoverable: exiting now\n",
    )


@pytest.mark.asyncio
async def test_stdout_archive_needs_no_writable_root_and_does_not_create_dash():
    ws = Workspace({"/data": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.READ)
    await ws.shell("printf hello > /data/a")
    result = await ws.shell("tar -cvf - -C /data a | tar -xOf -")
    assert result.exit_code == 0
    assert await result.materialize_stdout() == b"hello"
    assert await result.materialize_stderr() == b"a\n"
    assert (await ws.shell("test ! -e /-")).exit_code == 0
    await ws.close()


SEEDED = "cd /data && printf '1\\n' > a; printf '2\\n' > b; "


@pytest.mark.parametrize(
    ("line", "expected"),
    [
        pytest.param(
            "printf 'a\\n\\nb\\n' > l; printf 'a\\0b\\0' > n; tar -cf o.tar "
            "-T l; tar -tf o.tar; tar -cf n.tar --null -T n; tar -tf n."
            "tar",
            (0, b"a\nb\na\nb\n", b""),
            id="names_lists",
        ),
        pytest.param(
            "printf 'a\\n' > x; tar -cf o.tar -X x a b; tar -tf o.tar",
            (0, b"b\n", b""),
            id="exclude_list",
        ),
        pytest.param(
            "tar -cf o.tar -X nope a; echo rc=$?; wc -c < o.tar",
            (
                0,
                b"rc=2\n0\n",
                (
                    b"tar: nope: No such file or directory\ntar: Er"
                    b"ror is not recoverable: exiting now\n"
                ),
            ),
            id="unreadable_exclude_list",
        ),
        pytest.param(
            "tar -caf o.tgz a; tar -tzf o.tgz",
            (0, b"a\n", b""),
            id="codec_from_suffix",
        ),
        pytest.param(
            "touch -d 2001-02-03T04:05:06Z a; chmod 640 a; tar -cf o.ta"
            "r a; tar -tvf o.tar | cut -c1-10; tar -tvf o.tar | grep -c"
            " '2001-02-03 04:05 a'; tar --mtime=@0 -cf m.tar a; tar -tv"
            "f m.tar | grep -c '1970-01-01 00:00 a'",
            (0, b"-rw-r-----\n1\n1\n", b""),
            id="records_time_and_mode",
        ),
        pytest.param(
            "tar -cf o.tar a; tar -rf o.tar b; tar -tf o.tar; tar --del"
            "ete -f o.tar a; tar -tf o.tar",
            (0, b"a\nb\nb\n", b""),
            id="append_and_delete",
        ),
        pytest.param(
            "tar -cf o.tar a; echo KEEP > a; tar -xkf o.tar; echo rc=$?"
            "; cat a; tar --skip-old-files -xf o.tar; echo rc=$?; cat a",
            (
                0,
                b"rc=2\nKEEP\nrc=0\nKEEP\n",
                (
                    b"tar: a: Cannot open: File exists\ntar: Exitin"
                    b"g with failure status due to previous errors"
                    b"\n"
                ),
            ),
            id="keep_and_skip_old_files",
        ),
        pytest.param(
            "tar -cf o.tar a; mkdir o; tar -C o --transform=s/a/z/ -xf "
            "o.tar; ls o",
            (0, b"z\n", b""),
            id="transform",
        ),
        pytest.param(
            "mkdir .git; echo 1 > .git/c; tar --exclude-vcs -cf o.tar ."
            "git a; tar -tf o.tar",
            (0, b"a\n", b""),
            id="exclude_vcs",
        ),
        pytest.param(
            "chmod 755 a; chmod 666 b; mkdir d; tar -cf o."
            "tar a b d; mkdir o; cd o; tar -xf ../o.tar; stat -c '%a %n"
            "' a b d; cd ..; mkdir m; cd m; umask 077; tar -xf ../o.tar"
            "; stat -c '%a %n' a b d; cd ..; mkdir p; cd p; tar -xpf .."
            "/o.tar; stat -c '%a %n' a b d",
            (
                0,
                b"755 a\n644 b\n755 d\n700 a\n600 b\n700 d\n755 a\n666 b\n755 d\n",
                b"",
            ),
            id="extract_gives_the_member_mode_under_the_umask",
        ),
        pytest.param(
            "chmod 755 a; tar -cf d.tar a; chmod 644 a; tar -rf d.tar a; rm a; "
            "tar -xf d.tar; stat -c %a a",
            (0, b"644\n", b""),
            id="a_later_member_sets_back_an_earlier_mode",
        ),
    ],
)
@pytest.mark.asyncio
async def test_tar_options_behave_as_pinned(
    line: str, expected: tuple[int, bytes, bytes]
) -> None:
    assert await _shell(SEEDED + line, {}) == expected


@pytest.mark.asyncio
async def test_a_piped_extract_lands_every_member():
    ws = Workspace(
        {"/data": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE
    )
    try:
        made = await ws.shell(
            "cd /data && for d in $(seq 12); do mkdir -p src/d$d; for f in "
            "$(seq 100); do echo $d.$f > src/d$d/f$f; done; done; chmod +x "
            "src/d1/f1; mkdir out"
        )
        assert made.exit_code == 0
        r = await ws.shell("tar -cf - -C /data src | tar -xf - -C /data/out")
        assert (r.exit_code, await r.materialize_stderr()) == (0, b"")
        landed = [
            len(await ws.vfs.readdir(f"/data/out/src/d{d}"))
            for d in range(1, 13)
        ]
        assert landed == [100] * 12
        mode = await ws.shell("stat -c %a /data/out/src/d1/f1")
        assert await mode.stdout_str() == "755\n"
    finally:
        await ws.close()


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
async def test_a_mount_root_on_a_names_list_is_refused_like_an_operand():
    line = "cd /data; printf '/m\\n' > l; tar -cf o.tar -T l; echo rc=$?"
    assert await _mounted(line) == (
        0,
        b"rc=2\n",
        b"tar: /m: Cannot open: Device or resource busy\n"
        b"tar: Error is not recoverable: exiting now\n",
    )


def test_tar_cz_tf(env):
    env.create_file("a.txt", b"aaa\n")
    env.create_file("b.txt", b"bbb\n")
    env.run("tar -c -z -f /data/out.tar.gz /data/a.txt /data/b.txt")
    listing = env.run("tar -t -f /data/out.tar.gz")
    names = listing.strip().splitlines()
    assert "a.txt" in " ".join(names)
    assert "b.txt" in " ".join(names)


def test_tar_j_create_list(env):
    env.create_file("a.txt", b"aaa\n")
    env.create_file("b.txt", b"bbb\n")
    env.run("tar -c -j -f /data/out.tar.bz2 /data/a.txt /data/b.txt")
    listing = env.run("tar -t -f /data/out.tar.bz2")
    names = listing.strip().splitlines()
    assert "a.txt" in " ".join(names)
    assert "b.txt" in " ".join(names)


def test_tar_J_create_list(env):
    env.create_file("a.txt", b"aaa\n")
    env.create_file("b.txt", b"bbb\n")
    env.run("tar -c -J -f /data/out.tar.xz /data/a.txt /data/b.txt")
    listing = env.run("tar -t -f /data/out.tar.xz")
    names = listing.strip().splitlines()
    assert "a.txt" in " ".join(names)
    assert "b.txt" in " ".join(names)


def test_tar_strip_components(env):
    env.create_file("extracted/.keep", b"")
    env.create_file("a.txt", b"aaa\n")
    env.run("tar -c -z -f /data/out.tar.gz /data/a.txt")
    env.run(
        "tar -x -z -f /data/out.tar.gz --strip-components 1 -C /data/extracted"
    )
    content = env.run("cat /data/extracted/a.txt")
    assert "aaa" in content


def test_tar_exclude(env):
    env.create_file("a.txt", b"aaa\n")
    env.create_file("b.txt", b"bbb\n")
    env.run(
        "tar -c -z -f /data/out.tar.gz --exclude b.txt /data/a.txt /data/b.txt"
    )
    listing = env.run("tar -t -f /data/out.tar.gz")
    names = listing.strip().splitlines()
    assert "b.txt" not in " ".join(names)
    assert "a.txt" in " ".join(names)


def test_tar_v(env):
    env.create_file("a.txt", b"aaa\n")
    env.run("tar -c -v -z -f /data/out.tar.gz /data/a.txt")
    listing = env.run("tar -t -f /data/out.tar.gz")
    assert "a.txt" in listing


def test_tar_old_style_cluster_create_list_extract(env):
    env.create_file("ex/.keep", b"")
    env.create_file("a.txt", b"aaa\n")
    env.run("tar czf /data/out.tar.gz /data/a.txt")
    listing = env.run("tar tzf /data/out.tar.gz")
    assert "a.txt" in listing
    env.run("tar xzf /data/out.tar.gz -C /data/ex")
    assert "aaa" in env.run("cat /data/ex/data/a.txt")


def test_tar_old_style_value_letter_before_bool_letter_compresses(env):
    # GNU: `tar cfz a.tgz f` gzips, so -f takes the archive and z stays
    # a flag; listing it back with -z proves the stream is gzip.
    env.create_file("a.txt", b"aaa\n")
    env.run("tar cfz /data/out.tar.gz /data/a.txt")
    assert "a.txt" in env.run("tar tzf /data/out.tar.gz")


def test_tar_old_style_two_value_letters_bind_in_letter_order(env):
    env.create_file("ex/.keep", b"")
    env.create_file("a.txt", b"aaa\n")
    env.run("tar czf /data/out.tar.gz /data/a.txt")
    env.run("tar xzCf /data/ex /data/out.tar.gz")
    assert "aaa" in env.run("cat /data/ex/data/a.txt")


def test_tar_old_style_verbose_lists_members(env):
    env.create_file("a.txt", b"aaa\n")
    assert "a.txt" in env.run("tar cvzf /data/out.tar.gz /data/a.txt")


def _tgz_bytes() -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tf:
        folder = tarfile.TarInfo(name="./memory")
        folder.type = tarfile.DIRTYPE
        tf.addfile(folder)
        for name in ("./memory/memory.json", "./other.txt"):
            info = tarfile.TarInfo(name=name)
            data = f"content:{name}\n".encode()
            info.size = len(data)
            tf.addfile(info, io.BytesIO(data))
    return gzip.compress(buf.getvalue())


def _seed_archive(env) -> None:
    env.run("tee /data/files.tar.gz", stdin=_tgz_bytes())


def test_tar_t_selector_lists_only_the_member(env):
    _seed_archive(env)
    out = env.run("tar -tzf /data/files.tar.gz ./memory/memory.json")
    assert out == "./memory/memory.json\n"


def test_tar_t_dir_selector_takes_the_subtree(env):
    _seed_archive(env)
    out = env.run("tar -tzf /data/files.tar.gz ./memory")
    assert out == "./memory/\n./memory/memory.json\n"


def test_tar_t_selector_matches_stored_spelling_only(env):
    _seed_archive(env)
    result = asyncio.run(
        env.ws.shell("tar -tzf /data/files.tar.gz memory/memory.json")
    )
    assert result.exit_code == 2
    stderr = result.stderr.decode()
    assert "tar: memory/memory.json: Not found in archive" in stderr
    assert "Exiting with failure status due to previous errors" in stderr


def test_tar_xO_streams_member_bytes_to_stdout(env):
    _seed_archive(env)
    out = env.run("tar -xOzf /data/files.tar.gz ./memory/memory.json")
    assert out == "content:./memory/memory.json\n"
    listing = env.run("find /data -name 'memory.json'")
    assert listing.strip() == ""


def test_tar_xvO_lists_names_on_stderr(env):
    _seed_archive(env)
    result = asyncio.run(
        env.ws.shell("tar -xvOzf /data/files.tar.gz ./memory/memory.json")
    )
    assert result.exit_code == 0
    assert result.stderr.decode() == "./memory/memory.json\n"


def test_tar_x_selector_extracts_only_the_member(env):
    _seed_archive(env)
    env.run("mkdir -p /data/out")
    env.run("tar -xzf /data/files.tar.gz -C /data/out ./other.txt")
    assert env.run("cat /data/out/other.txt") == "content:./other.txt\n"
    assert env.run("find /data/out -name 'memory.json'").strip() == ""


def test_tar_x_mixed_hit_and_miss_extracts_and_exits_2(env):
    _seed_archive(env)
    env.run("mkdir -p /data/out2")
    result = asyncio.run(
        env.ws.shell(
            "tar -xzf /data/files.tar.gz -C /data/out2 ./other.txt nope"
        )
    )
    assert result.exit_code == 2
    assert "tar: nope: Not found in archive" in result.stderr.decode()
    assert env.run("cat /data/out2/other.txt") == "content:./other.txt\n"


def test_tar_x_extracts_into_cwd_with_dot_components_cleaned(env):
    _seed_archive(env)
    env.run("tar -xzf /data/files.tar.gz")
    assert (
        env.run("cat /data/memory/memory.json")
        == "content:./memory/memory.json\n"
    )
    assert "/data/./memory" not in env.run("find /data")


GNU_TAR = [
    (
        "mkdir d; "
        "printf a > d/f; "
        "printf b > d/g; "
        "tar -cf t.tar -C d f g; "
        "tar -tf t.tar",
        "f\ng\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "printf b > d/g.log; "
        "tar -cf t.tar --exclude='*.log' d; "
        "tar -tf t.tar",
        "d/\nd/f\n",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/f; tar -cvf t.tar d",
        "d/\nd/f\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "tar -cf t.tar d; "
        "printf b > d/f; "
        "tar -xkf t.tar; "
        "echo rc=$?; "
        "cat d/f",
        "rc=2\nb",
        "tar: d/f: Cannot open: File exists\n"
        "tar: Exiting with failure status due to previous errors\n",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "tar -cf t.tar d; "
        "printf b > d/f; "
        "tar -xf t.tar --keep-old-files; "
        "echo rc=$?; "
        "cat d/f",
        "rc=2\nb",
        "tar: d/f: Cannot open: File exists\n"
        "tar: Exiting with failure status due to previous errors\n",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "tar -cf t.tar d; "
        "printf b > d/f; "
        "tar -xf t.tar --overwrite; "
        "cat d/f",
        "a",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "printf b > d/g; "
        "tar -cf t.tar d; "
        "rm -r d; "
        "tar -xf t.tar d/g; "
        "ls d",
        "g\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "tar -cf t.tar d; "
        "tar -xf t.tar d/nope; "
        "echo rc=$?",
        "rc=2\n",
        "tar: d/nope: Not found in archive\n"
        "tar: Exiting with failure status due to previous errors\n",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "tar -cf t.tar d; "
        "tar -tf t.tar nope; "
        "echo rc=$?",
        "rc=2\n",
        "tar: nope: Not found in archive\n"
        "tar: Exiting with failure status due to previous errors\n",
        0,
    ),
    (
        "printf a > f; "
        "tar -cf t.tar f; "
        "printf b > g; "
        "tar -rf t.tar g; "
        "tar -tf t.tar",
        "f\ng\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf a > d/e/f; "
        "tar -cf t.tar d; "
        "mkdir x; "
        "tar -xf t.tar -C x --strip-components=1; "
        "ls -R x",
        "x:\ne\n\nx/e:\nf\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf a > d/e/f; "
        "tar -cf t.tar d; "
        "mkdir x; "
        "tar -xf t.tar -C x --strip-components=5; "
        "ls -R x",
        "x:\n",
        "",
        0,
    ),
    (
        "printf a > f; tar -cf - f | tar -tf -",
        "f\n",
        "",
        0,
    ),
    (
        "printf a > f; tar -czf t.tgz f; tar -tzf t.tgz; tar -xzOf t.tgz f",
        "f\na",
        "",
        0,
    ),
    (
        "printf a > f; tar -cjf t.tbz f; tar -tjf t.tbz",
        "f\n",
        "",
        0,
    ),
    (
        "printf a > f; tar -cJf t.txz f; tar -tJf t.txz",
        "f\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "tar -caf t.tar.gz f; "
        "gzip -t t.tar.gz; "
        "echo rc=$?; "
        "tar -tf t.tar.gz",
        "rc=0\nf\n",
        "",
        0,
    ),
    (
        "printf a > f; tar -cf t.tar f; tar -xOf t.tar f",
        "a",
        "",
        0,
    ),
    (
        "printf a > f; tar -cf t.tar /data/f; tar -tf t.tar",
        "data/f\n",
        "tar: Removing leading `/' from member names\n",
        0,
    ),
    (
        "printf a > f; tar -cPf t.tar /data/f; tar -tPf t.tar",
        "/data/f\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "ln -s f l; "
        "tar -cf t.tar l; "
        "tar -tvf t.tar | awk '{print $1, $6, $7, $8}'",
        "lrwxrwxrwx l -> f\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "ln -s f l; "
        "tar -chf t.tar l; "
        "tar -tvf t.tar | awk '{print $1, $6}'",
        "-rw-r--r-- l\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "tar -cf t.tar f g; "
        "tar --delete -f t.tar f; "
        "tar -tf t.tar",
        "g\n",
        "",
        0,
    ),
    (
        "printf a > f1; "
        "printf b > f2; "
        "printf c > g; "
        "tar -cf t.tar f1 f2 g; "
        "tar -tf t.tar --wildcards 'f*'",
        "f1\nf2\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "printf b > g; "
        "printf 'f\\ng\\n' > list; "
        "tar -cf t.tar -T list; "
        "tar -tf t.tar",
        "f\ng\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "printf b > d/g; "
        "printf 'd/g\\n' > ex; "
        "tar -cf t.tar -X ex d; "
        "tar -tf t.tar",
        "d/\nd/f\n",
        "",
        0,
    ),
    (
        "tar -cf t.tar; echo rc=$?",
        "rc=2\n",
        "tar: Cowardly refusing to create an empty archive\n"
        "Try 'tar --help' or 'tar --usage' for more information.\n",
        0,
    ),
    (
        "tar -cf t.tar nope; echo rc=$?; tar -tf t.tar; echo rc=$?",
        "rc=2\nrc=0\n",
        "tar: nope: Cannot stat: No such file or directory\n"
        "tar: Exiting with failure status due to previous errors\n",
        0,
    ),
    (
        "printf 'not a tar' > t.tar; tar -tf t.tar; echo rc=$?",
        "rc=2\n",
        "tar: This does not look like a tar archive\n"
        "tar: Exiting with failure status due to previous errors\n",
        0,
    ),
    (
        "printf a > f; tar -cxf t.tar f; echo rc=$?",
        "rc=2\n",
        "tar: You may not specify more than one '-Acdtrux', "
        "'--delete' or  '--test-label' option\n"
        "Try 'tar --help' or 'tar --usage' for more information.\n",
        0,
    ),
    (
        "printf a > f; tar -f t.tar f; echo rc=$?",
        "rc=2\n",
        "tar: You must specify one of the '-Acdtrux', "
        "'--delete' or '--test-label' options\n"
        "Try 'tar --help' or 'tar --usage' for more information.\n",
        0,
    ),
    (
        "tar -tf nope.tar; echo rc=$?",
        "rc=2\n",
        "tar: nope.tar: Cannot open: No such file or directory\n"
        "tar: Error is not recoverable: exiting now\n",
        0,
    ),
    (
        "printf a > f; tar -cf t.tar f; tar -xf t.tar -C nope; echo rc=$?",
        "rc=2\n",
        "tar: nope: Cannot open: No such file or directory\n"
        "tar: Error is not recoverable: exiting now\n",
        0,
    ),
    (
        "printf a > f; tar -cf t.tar f f; tar -tf t.tar",
        "f\nf\n",
        "",
        0,
    ),
    (
        "printf a > f; tar cf t.tar f; tar tf t.tar",
        "f\n",
        "",
        0,
    ),
    (
        "printf a > f; tar -cf t.tar --transform 's/f/g/' f; tar -tf t.tar",
        "g\n",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/f; tar -cf t.tar d/; tar -tf t.tar",
        "d/\nd/f\n",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/f; tar -cf t.tar ./d; tar -tf t.tar",
        "./d/\n./d/f\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "cd d; "
        "tar -cf ../t.tar .; "
        "cd ..; "
        "tar -tf t.tar",
        "./\n./f\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "tar -cf t.tar f; "
        "tar -tvf t.tar | awk '{print $1, $3, $6}'",
        "-rw-r--r-- 1 f\n",
        "",
        0,
    ),
    (
        "printf a > f; "
        "touch -d '2000-01-02 03:04:05' f; "
        "tar -cf t.tar f; "
        "TZ=UTC tar -tvf t.tar | awk '{print $4, $5}'",
        "2000-01-02 03:04\n",
        "",
        0,
    ),
    (
        "printf a > f; tar -cf t.tar f; rm f; tar -xvf t.tar; cat f",
        "f\na",
        "",
        0,
    ),
    (
        "printf a > f; tar -cf t.tar f; tar -xf t.tar --to-stdout",
        "a",
        "",
        0,
    ),
    (
        "mkdir -p a/b; printf x > a/b/f; tar -cf t.tar a; tar -tf t.tar a/b",
        "a/b/\na/b/f\n",
        "",
        0,
    ),
    (
        "printf a > f; tar -cf t.tar f; tar -uf t.tar f; tar -tf t.tar",
        "f\n",
        "",
        0,
    ),
    (
        "printf a > f; tar --create --file=t.tar f; tar --list --file=t.tar",
        "f\n",
        "",
        0,
    ),
    (
        "printf a > f; tar -cf t.tar f; tar --extract --file=t.tar --verbose",
        "f\n",
        "",
        0,
    ),
    (
        "mkdir -p /data/tmix/sub && echo m1 | tee /data/tmix/a.txt > /dev/null && "
        "echo m2 | tee /data/tmix/b.txt > /dev/null && tar -c -f /data/tmix.tar "
        "/data/tmix/a.txt /data/tmix/sub/../b.txt && tar -t -f /data/tmix.tar",
        "data/tmix/a.txt\nb.txt\n",
        "tar: Removing leading `/' from member names\n"
        "tar: Removing leading `/' from hard link targets\n"
        "tar: Removing leading `/data/tmix/sub/../' from member names\n"
        "tar: Removing leading `/data/tmix/sub/../' from hard link targets\n",
        0,
    ),
    (
        "mkdir -p /data/tmix/sub && echo m1 | tee /data/tmix/a.txt > /dev/null && "
        "echo m2 | tee /data/tmix/b.txt > /dev/null && tar -c -v -f /data/tmix.tar "
        "/data/tmix/a.txt /data/tmix/sub/../b.txt && tar -t -f /data/tmix.tar",
        "/data/tmix/a.txt\n/data/tmix/sub/../b.txt\ndata/tmix/a.txt\nb.txt\n",
        "tar: Removing leading `/' from member names\n"
        "tar: Removing leading `/' from hard link targets\n"
        "tar: Removing leading `/data/tmix/sub/../' from member names\n"
        "tar: Removing leading `/data/tmix/sub/../' from hard link targets\n",
        0,
    ),
    (
        "mkdir -p /data/tord/sub && echo o | tee /data/tord/file.txt > /dev/null && "
        "(cd /data/tord/sub && tar -c -f /data/tord.tar missing ../file.txt)",
        "",
        "tar: missing: Cannot stat: No such file or directory\n"
        "tar: Removing leading `../' from member names\n"
        "tar: Removing leading `../' from hard link targets\n"
        "tar: Exiting with failure status due to previous errors\n",
        2,
    ),
    (
        "mkdir -p /data/tord/sub && echo o | tee /data/tord/file.txt > /dev/null && "
        "(cd /data/tord/sub && tar -c -v -f /data/tord.tar missing ../file.txt)",
        "../file.txt\n",
        "tar: missing: Cannot stat: No such file or directory\n"
        "tar: Removing leading `../' from member names\n"
        "tar: Removing leading `../' from hard link targets\n"
        "tar: Exiting with failure status due to previous errors\n",
        2,
    ),
    (
        "mkdir -p d/s; "
        "printf a > d/s/f; "
        "tar -cvf x.tar /data/d 2>&1; "
        "echo rc=$?",
        "tar: Removing leading `/' from member names\n"
        "/data/d/\n"
        "/data/d/s/\n"
        "/data/d/s/f\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf a > d/s/f; "
        "tar -cvf x.tar d/../d 2>&1; "
        "echo rc=$?",
        "tar: Removing leading `d/../' from member names\n"
        "d/../d/\n"
        "d/../d/s/\n"
        "d/../d/s/f\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "printf b > g; "
        "tar -cvf - d missing g 2>&1 >/dev/null; "
        "echo rc=$?",
        "d/\n"
        "d/f\n"
        "tar: missing: Cannot stat: No such file or directory\n"
        "g\n"
        "tar: Exiting with failure status due to previous errors\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "printf b > g; "
        "tar -cvf x.tar -C d f missing -C .. g 2>&1; "
        "echo rc=$?",
        "f\n"
        "tar: missing: Cannot stat: No such file or directory\n"
        "g\n"
        "tar: Exiting with failure status due to previous errors\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "printf b > g; "
        "tar -cvf x.tar d /data/g 2>&1; "
        "echo rc=$?",
        "d/\n"
        "d/f\n"
        "tar: Removing leading `/' from member names\n"
        "/data/g\n"
        "tar: Removing leading `/' from hard link targets\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "printf b > g; "
        "tar -cvf x.tar d x.tar g 2>&1; "
        "echo rc=$?",
        "d/\n"
        "d/f\n"
        "tar: x.tar: archive cannot contain itself; not dumped\n"
        "g\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "printf b > g; "
        "tar -cvf x.tar d g missing 2>&1; "
        "echo rc=$?",
        "d/\n"
        "d/f\n"
        "g\n"
        "tar: missing: Cannot stat: No such file or directory\n"
        "tar: Exiting with failure status due to previous errors\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "printf b > g; "
        "tar -cvf x.tar d m1 g m2 2>&1; "
        "echo rc=$?",
        "d/\n"
        "d/f\n"
        "tar: m1: Cannot stat: No such file or directory\n"
        "g\n"
        "tar: m2: Cannot stat: No such file or directory\n"
        "tar: Exiting with failure status due to previous errors\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "printf b > g; "
        "tar -cvf x.tar d missing g 2>&1; "
        "echo rc=$?",
        "d/\n"
        "d/f\n"
        "tar: missing: Cannot stat: No such file or directory\n"
        "g\n"
        "tar: Exiting with failure status due to previous errors\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "printf b > g; "
        "tar -cvf x.tar g ../data/d 2>&1; "
        "echo rc=$?",
        "g\n"
        "tar: Removing leading `../' from member names\n"
        "../data/d/\n"
        "../data/d/f\n"
        "tar: Removing leading `../' from hard link targets\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "printf b > g; "
        "tar -cvf x.tar g /data/d missing 2>&1; "
        "echo rc=$?",
        "g\n"
        "tar: Removing leading `/' from member names\n"
        "/data/d/\n"
        "/data/d/f\n"
        "tar: Removing leading `/' from hard link targets\n"
        "tar: missing: Cannot stat: No such file or directory\n"
        "tar: Exiting with failure status due to previous errors\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "printf b > g; "
        "tar -cvf x.tar g; "
        "sleep 1; "
        "touch g; "
        "tar -uvf x.tar g missing d 2>&1; "
        "echo rc=$?",
        "g\n"
        "g\n"
        "tar: missing: Cannot stat: No such file or directory\n"
        "d/\n"
        "d/f\n"
        "tar: Exiting with failure status due to previous errors\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "printf b > g; "
        "tar -cvf x.tar g; "
        "tar -rvf x.tar d missing 2>&1; "
        "echo rc=$?",
        "g\n"
        "d/\n"
        "d/f\n"
        "tar: missing: Cannot stat: No such file or directory\n"
        "tar: Exiting with failure status due to previous errors\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "printf b > g; "
        "tar -cvf x.tar missing d g 2>&1; "
        "echo rc=$?",
        "tar: missing: Cannot stat: No such file or directory\n"
        "d/\n"
        "d/f\n"
        "g\n"
        "tar: Exiting with failure status due to previous errors\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "printf b > g; "
        "tar -cvvf x.tar d missing g 2>&1 | sed 's/ .* / /'; "
        "echo rc=$?",
        "drwxr-xr-x d/\n"
        "-rw-r--r-- d/f\n"
        "tar: directory\n"
        "-rw-r--r-- g\n"
        "tar: errors\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "printf b > g; "
        "tar -czvf x.tgz d missing g 2>&1; "
        "echo rc=$?",
        "d/\n"
        "d/f\n"
        "tar: missing: Cannot stat: No such file or directory\n"
        "g\n"
        "tar: Exiting with failure status due to previous errors\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "tar -cf x.tar d; "
        "tar -rvf x.tar x.tar d 2>&1; "
        "echo rc=$?",
        "tar: x.tar: archive cannot contain itself; not dumped\n"
        "d/\n"
        "d/f\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/f; tar -cvzf x.tgz d x.tgz 2>&1; echo rc=$?",
        "d/\nd/f\nx.tgz\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/f; tar -cvf x.tar /data/d/ 2>&1; echo rc=$?",
        "tar: Removing leading `/' from member names\n"
        "/data/d/\n"
        "/data/d/f\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "tar -cvf x.tar /data/d/../d/f 2>&1; "
        "echo rc=$?",
        "tar: Removing leading `/data/d/../' from member names\n"
        "/data/d/../d/f\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf a > d/f; "
        "tar -cvf x.tar d x.tar 2>&1; "
        "echo rc=$?; "
        "tar -tf x.tar",
        "d/\n"
        "d/f\n"
        "tar: x.tar: archive cannot contain itself; not dumped\n"
        "rc=0\n"
        "d/\n"
        "d/f\n",
        "",
        0,
    ),
    (
        "mkdir d; printf a > d/f; tar -cvf x.tar d/../d/f 2>&1; echo rc=$?",
        "tar: Removing leading `d/../' from member names\nd/../d/f\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir e; "
        "printf b > g; "
        "tar -cvf x.tar /data/e /data/g 2>&1; "
        "echo rc=$?",
        "tar: Removing leading `/' from member names\n"
        "/data/e/\n"
        "/data/g\n"
        "tar: Removing leading `/' from hard link targets\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir e; tar -cvf x.tar /data/e 2>&1; echo rc=$?",
        "tar: Removing leading `/' from member names\n/data/e/\nrc=0\n",
        "",
        0,
    ),
    (
        "printf b > g; tar -cvPf x.tar /data/g 2>&1; echo rc=$?",
        "/data/g\nrc=0\n",
        "",
        0,
    ),
    (
        "printf b > g; tar -cvf - /data/g 2>&1 >/dev/null; echo rc=$?",
        "tar: Removing leading `/' from member names\n/data/g\nrc=0\n",
        "",
        0,
    ),
    (
        "printf b > g; tar -cvf x.tar --transform s/g/h/ g 2>&1; echo rc=$?",
        "g\nrc=0\n",
        "",
        0,
    ),
    (
        "printf b > g; tar -cvf x.tar ./g 2>&1; echo rc=$?",
        "./g\nrc=0\n",
        "",
        0,
    ),
    (
        "printf b > g; tar -cvf x.tar ../data/g /data/g 2>&1; echo rc=$?",
        "tar: Removing leading `../' from member names\n"
        "../data/g\n"
        "tar: Removing leading `../' from hard link targets\n"
        "tar: Removing leading `/' from member names\n"
        "/data/g\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf b > g; tar -cvf x.tar //data/g 2>&1; echo rc=$?",
        "tar: Removing leading `//' from member names\n//data/g\nrc=0\n",
        "",
        0,
    ),
    (
        "printf b > g; tar -cvf x.tar /./data/g 2>&1; echo rc=$?",
        "tar: Removing leading `/' from member names\n/./data/g\nrc=0\n",
        "",
        0,
    ),
    (
        "printf b > g; tar -cvf x.tar /data/../data/g 2>&1; echo rc=$?",
        "tar: Removing leading `/data/../' from member names\n"
        "/data/../data/g\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf b > g; tar -cvf x.tar /data/g ../data/g 2>&1; echo rc=$?",
        "tar: Removing leading `/' from member names\n"
        "/data/g\n"
        "tar: Removing leading `/' from hard link targets\n"
        "tar: Removing leading `../' from member names\n"
        "../data/g\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf b > g; tar -cvf x.tar /data/g /data/g 2>&1; echo rc=$?",
        "tar: Removing leading `/' from member names\n"
        "/data/g\n"
        "tar: Removing leading `/' from hard link targets\n"
        "/data/g\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf b > g; tar -cvf x.tar /data/g; echo rc=$?",
        "/data/g\nrc=0\n",
        "tar: Removing leading `/' from member names\n",
        0,
    ),
    (
        "printf b > g; tar -cvf x.tar g /data/g; echo rc=$?",
        "g\n/data/g\nrc=0\n",
        "tar: Removing leading `/' from member names\n",
        0,
    ),
    (
        "printf b > g; tar -cf x.tar /data/g /data/g; echo rc=$?",
        "rc=0\n",
        "tar: Removing leading `/' from member names\n"
        "tar: Removing leading `/' from hard link targets\n",
        0,
    ),
    (
        "printf b > g; tar -cf x.tar /data/g 2>&1; echo rc=$?; tar -tf x.tar",
        "tar: Removing leading `/' from member names\nrc=0\ndata/g\n",
        "",
        0,
    ),
    (
        "printf b > g; "
        "ln -s /data/g l; "
        "tar -cvhf x.tar /data/l 2>&1; "
        "echo rc=$?",
        "tar: Removing leading `/' from member names\n"
        "/data/l\n"
        "tar: Removing leading `/' from hard link targets\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf b > g; ln -s g l; tar -cvf x.tar /data/l 2>&1; echo rc=$?",
        "tar: Removing leading `/' from member names\n/data/l\nrc=0\n",
        "",
        0,
    ),
    (
        "printf b > g; "
        "ln g h; "
        "tar -cvf x.tar /data/g /data/h 2>&1; "
        "echo rc=$?",
        "tar: Removing leading `/' from member names\n"
        "/data/g\n"
        "tar: Removing leading `/' from hard link targets\n"
        "/data/h\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf b > g; ln g h; tar -cvf x.tar g h 2>&1; echo rc=$?",
        "g\nh\nrc=0\n",
        "",
        0,
    ),
    (
        "printf b > g; "
        "mkdir d; "
        "printf a > d/f; "
        "tar -cf x.tar d /data/g; "
        "echo rc=$?",
        "rc=0\n",
        "tar: Removing leading `/' from member names\n"
        "tar: Removing leading `/' from hard link targets\n",
        0,
    ),
    (
        "printf b > g; mkdir e; tar -cvf x.tar /data/e /data/g; echo rc=$?",
        "/data/e/\n/data/g\nrc=0\n",
        "tar: Removing leading `/' from member names\n"
        "tar: Removing leading `/' from hard link targets\n",
        0,
    ),
    (
        "printf b > g; mkdir e; tar -cf x.tar /data/e /data/g; echo rc=$?",
        "rc=0\n",
        "tar: Removing leading `/' from member names\n"
        "tar: Removing leading `/' from hard link targets\n",
        0,
    ),
    (
        "printf b > g; "
        "printf c > h; "
        "tar -cf x.tar /data/g /data/h; "
        "echo rc=$?",
        "rc=0\n",
        "tar: Removing leading `/' from member names\n"
        "tar: Removing leading `/' from hard link targets\n",
        0,
    ),
    (
        "printf b > g; printf c > h; tar -cf x.tar h /data/g; echo rc=$?",
        "rc=0\n",
        "tar: Removing leading `/' from member names\n"
        "tar: Removing leading `/' from hard link targets\n",
        0,
    ),
    (
        "printf b > g; "
        "printf c > h; "
        "tar -cvf x.tar /data/g /data/h; "
        "echo rc=$?",
        "/data/g\n/data/h\nrc=0\n",
        "tar: Removing leading `/' from member names\n"
        "tar: Removing leading `/' from hard link targets\n",
        0,
    ),
    (
        "printf b > g; printf c > h; tar -cvf x.tar h /data/g; echo rc=$?",
        "h\n/data/g\nrc=0\n",
        "tar: Removing leading `/' from member names\n"
        "tar: Removing leading `/' from hard link targets\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_TAR)
async def test_tar_answers_as_gnu_tar_does(line, stdout, stderr, status):
    # Outputs from GNU tar 1.35 (debian:stable-slim), each line in a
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


GNU_TAR_REFUSALS = [
    (
        [
            ("read", "/d/f", "EACCES"),
        ],
        "mkdir d; "
        "printf a > d/f; "
        "printf b > d/g; "
        "tar -cf x.tar d; "
        "echo rc=$?; "
        "tar -tf x.tar",
        "rc=2\nd/\nd/g\n",
        "tar: d/f: Cannot open: Permission denied\n"
        "tar: Exiting with failure status due to previous errors\n",
        0,
    ),
    (
        [
            ("read", "/d/f", "EACCES"),
        ],
        "mkdir d; "
        "printf a > d/f; "
        "printf b > d/g; "
        "tar -cvf x.tar d; "
        "echo rc=$?",
        "d/\nd/g\nrc=2\n",
        "tar: d/f: Cannot open: Permission denied\n"
        "tar: Exiting with failure status due to previous errors\n",
        0,
    ),
    (
        [
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
        ],
        "mkdir d; printf a > d/f; tar -cf x.tar d; echo rc=$?",
        "rc=2\n",
        "tar: d: Cannot open: Permission denied\n"
        "tar: Exiting with failure status due to previous errors\n",
        0,
    ),
    (
        [
            ("write", "/d/f", "EACCES"),
            ("create", "/d/f", "EACCES"),
        ],
        "printf a > f; "
        "tar -cf t.tar f; "
        "mkdir d; "
        "tar -xf t.tar -C d; "
        "echo rc=$?",
        "rc=2\n",
        "tar: f: Cannot open: Permission denied\n"
        "tar: Exiting with failure status due to previous errors\n",
        0,
    ),
    (
        [
            ("readdir", "/d/e", "EACCES"),
            ("read_tree", "/d/e", "EACCES"),
        ],
        "mkdir -p d/e; "
        "printf a > d/e/f; "
        "printf b > d/g; "
        "tar -cvf x.tar d; "
        "echo rc=$?; "
        "tar -tf x.tar",
        "d/\nd/g\nrc=2\nd/\nd/g\n",
        "tar: d/e: Cannot open: Permission denied\n"
        "tar: Exiting with failure status due to previous errors\n",
        0,
    ),
    (
        [
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
        ],
        "mkdir d; "
        "printf a > d/f; "
        "printf b > g; "
        "tar -cf x.tar d g; "
        "echo rc=$?; "
        "tar -tf x.tar",
        "rc=2\ng\n",
        "tar: d: Cannot open: Permission denied\n"
        "tar: Exiting with failure status due to previous errors\n",
        0,
    ),
    (
        [
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
        ],
        "mkdir d; printf a > d/f; tar -cvf x.tar d; echo rc=$?; tar -tf x.tar",
        "rc=2\n",
        "tar: d: Cannot open: Permission denied\n"
        "tar: Exiting with failure status due to previous errors\n",
        0,
    ),
    (
        [
            ("readdir", "/d/e", "EACCES"),
            ("read_tree", "/d/e", "EACCES"),
        ],
        "mkdir -p d/e; tar -czf x.tgz d; echo rc=$?; tar -tzf x.tgz",
        "rc=2\nd/\n",
        "tar: d/e: Cannot open: Permission denied\n"
        "tar: Exiting with failure status due to previous errors\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_TAR_REFUSALS
)
async def test_tar_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from GNU tar 1.35 (debian:stable-slim) run as an unprivileged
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


GNU_TAR_VERBOSE_REFUSALS = [
    (
        [
            ("read", "/g", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "printf a > f; "
        "printf b > g; "
        "printf c > h; "
        "test -e .arm; "
        "tar -cvf x.tar f g h 2>&1; "
        "echo rc=$?",
        "f\n"
        "tar: g: Cannot open: Permission denied\n"
        "h\n"
        "tar: Exiting with failure status due to previous errors\n"
        "rc=2\n",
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
        "tar -cvf x.tar f missing g 2>&1; "
        "echo rc=$?",
        "f\n"
        "tar: missing: Cannot stat: No such file or directory\n"
        "tar: g: Cannot open: Permission denied\n"
        "tar: Exiting with failure status due to previous errors\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        [
            ("readdir", "/d", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir d; "
        "printf a > d/f; "
        "printf b > g; "
        "test -e .arm; "
        "tar -cvf x.tar d g 2>&1; "
        "echo rc=$?",
        "tar: d: Cannot open: Permission denied\n"
        "g\n"
        "tar: Exiting with failure status due to previous errors\n"
        "rc=2\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_TAR_VERBOSE_REFUSALS
)
async def test_tar_verbose_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from GNU tar 1.35 (debian:stable-slim) run as an unprivileged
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
