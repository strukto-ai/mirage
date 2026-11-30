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
