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
import functools
import os
import sys
from unittest.mock import AsyncMock, patch

import pytest

from mirage import MountMode, Workspace
from mirage.cache.index import IndexConfig
from mirage.commands.builtin.utils.links import mount_view
from mirage.core.disk.fs import stat as disk_stat
from mirage.errors.types import QuotaExceededError
from mirage.io.stream import ensure_stream, prime_stream
from mirage.policy import Policy
from mirage.types import (
    LINK_TARGET_KEY,
    ContentType,
    FileSearchQuery,
    FileStat,
    FileType,
    MetadataFields,
    PathSpec,
)
from mirage.vfs.base import VFS
from mirage.vfs.disk import DiskVFS
from mirage.vfs.disk import disk as disk_module
from mirage.vfs.errors import VFSConfigError
from mirage.vfs.ram import RAMVFS
from mirage.vfs.types import ReadDirOptions
from mirage.workspace.planner.walk import dispatched_read_tree, tree_walk


@pytest.mark.parametrize("value", ["no", 1, None])
def test_folder_versions_must_be_a_boolean(tmp_path, value):
    root = tmp_path / "root"
    with pytest.raises(VFSConfigError) as exc:
        DiskVFS(str(root), folder_versions=value)
    assert str(exc.value) == "disk: folder_versions: must be a boolean"
    assert not root.exists()


def test_a_root_is_made_on_the_host_whoever_builds_the_disk(tmp_path):
    # Inside the block the program's own `os` calls on a mounted path go to
    # the mount; the root of a disk it builds there is still the host's.
    with Workspace({f"{tmp_path}/": RAMVFS()}, mode=MountMode.WRITE):
        DiskVFS(str(tmp_path / "root"))
    assert (tmp_path / "root").is_dir()


def test_a_capacity_that_is_not_a_size_is_refused(tmp_path):
    with pytest.raises(VFSConfigError, match="disk: capacity must be a size"):
        DiskVFS(str(tmp_path), capacity="1.5MB")


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.geteuid() == 0, reason="root can read chmod 000 folders"
)
@pytest.mark.parametrize("mode", [0, 0o400])
async def test_a_capped_root_counts_past_an_unreadable_folder(
    tmp_path, mode, caplog
):
    locked = tmp_path / "locked"
    locked.mkdir()
    (locked / "hidden").write_bytes(b"x" * 100)
    data = DiskVFS(str(tmp_path), capacity=4)
    ws = Workspace({"/d": (data, MountMode.WRITE)})
    caplog.set_level("DEBUG", logger="mirage.core.disk.fs.capacity")
    try:
        locked.chmod(mode)
        written = await ws.shell("printf hi > /d/a")
        report = await ws.shell("df /d")
        assert (written.exit_code, report.exit_code) == (0, 0)
        assert await written.stderr_str() == ""
        assert await report.stderr_str() == ""
        assert str(tmp_path) not in await report.stdout_str()
        assert "skipped while counting" in caplog.text
        assert (tmp_path / "a").read_bytes() == b"hi"
        assert data.usage is not None and data.usage.used == 2
        assert (await ws.shell("printf abc > /d/b")).exit_code == 1
        unreadable = await ws.shell("du /d")
        assert unreadable.exit_code == 1
        assert "Permission denied" in await unreadable.stderr_str()
        assert str(tmp_path) not in await unreadable.stderr_str()
    finally:
        locked.chmod(0o755)
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.geteuid() == 0, reason="root can read chmod 000 folders"
)
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"),
    [
        (
            "grep -c foo shut others a",
            "a:1\n",
            "grep: shut: Permission denied\ngrep: others: Permission denied\n",
            2,
        ),
        ("grep -cs foo shut a", "a:1\n", "", 2),
        ("grep -L foo shut", "", "grep: shut: Permission denied\n", 2),
        (
            "grep -c -d skip foo shut a",
            "a:1\n",
            "grep: shut: Permission denied\n",
            2,
        ),
        ("grep foo shut/", "", "grep: shut/: Permission denied\n", 2),
        (
            "grep -c foo mine listed a",
            "mine:0\nlisted:0\na:1\n",
            "grep: mine: Is a directory\ngrep: listed: Is a directory\n",
            2,
        ),
        ("grep -c -d skip foo mine listed a", "a:1\n", "", 0),
    ],
)
async def test_grep_counts_no_folder_it_may_not_open(
    tmp_path, line, stdout, stderr, status
):
    # Outputs from GNU grep 3.11 (debian:stable-slim), not run as root.
    folders = {"shut": 0, "others": 0o044, "mine": 0o700, "listed": 0o400}
    (tmp_path / "a").write_text("foo\n")
    for name, mode in folders.items():
        (tmp_path / name).mkdir()
        (tmp_path / name / "b").write_text("foo\n")
        (tmp_path / name).chmod(mode)
    ws = Workspace({"/w": DiskVFS(str(tmp_path))}, mode=MountMode.READ)
    try:
        await ws.shell("cd /w")
        ran = await ws.shell(line)
        assert (
            await ran.stdout_str(),
            await ran.stderr_str(),
            ran.exit_code,
        ) == (stdout, stderr, status)
        with pytest.raises(PermissionError):
            await ws.vfs.read("/w/shut")
        with pytest.raises(IsADirectoryError):
            await ws.vfs.read("/w/listed")
    finally:
        for name in folders:
            (tmp_path / name).chmod(0o755)
        await ws.close()


@pytest.mark.asyncio
async def test_a_capped_root_counts_what_it_holds_and_refuses_growth(tmp_path):
    (tmp_path / "pre").write_bytes(b"xx")
    data = DiskVFS(str(tmp_path), capacity=12)
    ws = Workspace({"/d": (data, MountMode.WRITE)})
    try:
        assert (await ws.shell("printf 12345678 > /d/a")).exit_code == 0
        refused = await ws.shell("printf 123 > /d/b")
        assert refused.exit_code == 1
        assert (
            await refused.stderr_str()
            == "bash: line 1: /d/b: Disk quota exceeded\n"
        )
        assert (
            await ws.shell("rm /d/a; printf 1234567 > /d/b")
        ).exit_code == 0
        assert (await ws.shell("cp /d/b /d/c")).exit_code == 1
        assert (await ws.shell("mv /d/b /d/c")).exit_code == 0
        assert (await ws.shell("truncate -s 13 /d/c")).exit_code == 1
        assert data.usage is not None and data.usage.used == 9
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.geteuid() == 0, reason="root can list execute-only folders"
)
@pytest.mark.parametrize(
    ("mode", "command"),
    [
        (0o111, "printf x > /d/locked/known"),
        (0o333, "rm /d/locked/known"),
        (0o333, "mv /d/locked/known /d/locked/other"),
        (0o333, "mv /d/locked /d/renamed; printf x > /d/renamed/known"),
    ],
)
async def test_skipped_bytes_never_credit_other_writes(
    tmp_path, mode, command
):
    locked = tmp_path / "locked"
    locked.mkdir()
    (locked / "known").write_bytes(b"x" * 100)
    (tmp_path / "plain").write_bytes(b"123")
    data = DiskVFS(str(tmp_path), capacity=4)
    ws = Workspace({"/d": (data, MountMode.WRITE)})
    try:
        locked.chmod(mode)
        changed = await ws.shell(command)
        assert changed.exit_code == 1
        assert "Permission denied" in await changed.stderr_str()
        assert (await data.capacity()).used == 3
        assert data.usage is not None and data.usage.used == 3
        assert (await ws.shell("printf 12 > /d/new")).exit_code == 1
        assert not (tmp_path / "new").exists()
        assert (await ws.shell("printf 1 > /d/new")).exit_code == 0
        assert data.usage.used == 4
    finally:
        (locked if locked.exists() else tmp_path / "renamed").chmod(0o755)
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.geteuid() == 0, reason="root can list execute-only folders"
)
async def test_reusing_a_skipped_directory_name_does_not_exempt_new_files(
    tmp_path,
):
    locked = tmp_path / "locked"
    locked.mkdir()
    (locked / "known").write_bytes(b"x" * 100)
    (tmp_path / "plain").write_bytes(b"123")
    data = DiskVFS(str(tmp_path), capacity=4)
    ws = Workspace({"/d": (data, MountMode.WRITE)})
    try:
        locked.chmod(0o333)
        assert (
            await ws.shell("mv /d/locked /d/renamed; mkdir /d/locked")
        ).exit_code == 0
        assert (await ws.shell("printf 12 > /d/locked/new")).exit_code == 1
        assert not (locked / "new").exists()
        assert (await ws.shell("printf 1 > /d/locked/new")).exit_code == 0
        assert data.usage is not None and data.usage.used == 4
    finally:
        (
            tmp_path / "renamed" if (tmp_path / "renamed").exists() else locked
        ).chmod(0o755)
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.geteuid() == 0, reason="root can list execute-only folders"
)
@pytest.mark.parametrize("existing", [False, True])
async def test_copy_from_an_unlisted_folder_reserves_actual_bytes(
    tmp_path, existing
):
    locked = tmp_path / "locked"
    locked.mkdir()
    (locked / "source").write_bytes(b"abcde")
    (tmp_path / "plain").write_bytes(b"12")
    destination = tmp_path / "destination"
    if existing:
        destination.write_bytes(b"Z")
    data = DiskVFS(str(tmp_path), capacity=4)
    ws = Workspace({"/d": (data, MountMode.WRITE)})
    try:
        locked.chmod(0o111)
        refused = await ws.shell("cp /d/locked/source /d/destination")
        assert refused.exit_code == 1
        assert "Permission denied" in await refused.stderr_str()
        assert (
            destination.read_bytes() == b"Z"
            if existing
            else not destination.exists()
        )
        assert (locked / "source").read_bytes() == b"abcde"
    finally:
        locked.chmod(0o755)
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.geteuid() == 0, reason="root can list execute-only folders"
)
@pytest.mark.parametrize("limit", [4, 8])
async def test_move_from_an_unlisted_folder_reserves_counted_growth(
    tmp_path, limit
):
    locked = tmp_path / "locked"
    locked.mkdir()
    (locked / "source").write_bytes(b"abcde")
    (tmp_path / "plain").write_bytes(b"123")
    data = DiskVFS(str(tmp_path), capacity=limit)
    ws = Workspace({"/d": (data, MountMode.WRITE)})
    try:
        locked.chmod(0o333)
        moved = await ws.shell("mv /d/locked/source /d/destination")
        assert moved.exit_code == 1
        assert "Permission denied" in await moved.stderr_str()
        assert (await data.capacity()).used == 3
        assert data.usage is not None and data.usage.used == 3
        assert data.usage.pending == 0
        assert (locked / "source").read_bytes() == b"abcde"
        assert not (tmp_path / "destination").exists()
    finally:
        locked.chmod(0o755)
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.geteuid() == 0, reason="root can list execute-only folders"
)
@pytest.mark.parametrize("mode", [0, 0o755])
async def test_setattr_recounts_bytes_made_visible_by_owner_access(
    tmp_path, mode
):
    locked = tmp_path / "locked"
    locked.mkdir()
    (locked / "known").write_bytes(b"x" * 100)
    (tmp_path / "plain").write_bytes(b"123")
    data = DiskVFS(str(tmp_path), capacity=4)
    try:
        locked.chmod(0o111)
        assert (await data.capacity()).used == 3
        await data.setattr(PathSpec.from_str_path("/locked"), mode=mode)
        await data.unlink(PathSpec.from_str_path("/locked/known"))
        assert data.usage is not None and data.usage.used == 3
        with pytest.raises(QuotaExceededError):
            await data.write(PathSpec.from_str_path("/new"), b"12")
    finally:
        locked.chmod(0o755)
        await data.close()


@pytest.mark.asyncio
async def test_parallel_writers_never_pass_the_disk_cap(tmp_path):
    data = DiskVFS(str(tmp_path), capacity=10)
    ws = Workspace({"/d": (data, MountMode.WRITE)})
    try:
        results = await asyncio.gather(
            *(ws.shell(f"printf 123 > /d/f{i}") for i in range(20))
        )
        assert sum(r.exit_code == 0 for r in results) == 3
        on_disk = sum(f.stat().st_size for f in tmp_path.iterdir())
        assert data.usage is not None
        assert (data.usage.used, data.usage.pending) == (on_disk, 0)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_write_past_mirage_is_counted_after_the_caches_drop(tmp_path):
    data = DiskVFS(str(tmp_path), capacity=10)
    ws = Workspace({"/d": (data, MountMode.WRITE)})
    try:
        assert (await ws.shell("printf 12345 > /d/a")).exit_code == 0
        (tmp_path / "native").write_bytes(b"x" * 5)
        data.client.forget()
        assert (await ws.shell("printf 1 > /d/b")).exit_code == 1
        assert (await data.capacity()).used == 10
    finally:
        await ws.close()


def test_get_state_saves_the_capacity_only_when_capped(tmp_path):
    assert "capacity" not in DiskVFS(str(tmp_path)).get_state()["config"]
    state = DiskVFS(str(tmp_path), capacity=10).get_state()
    assert state["config"]["capacity"] == 10


@pytest.mark.asyncio
async def test_a_copy_past_what_it_reserved_is_cut_back(tmp_path, monkeypatch):
    (tmp_path / "src").write_bytes(b"x")
    data = DiskVFS(str(tmp_path), capacity=10)
    copy = disk_module._copy

    async def grown(client, src, dst):
        (tmp_path / "src").write_bytes(b"y" * 12)
        await copy(client, src, dst)

    monkeypatch.setattr(disk_module, "_copy", grown)
    with pytest.raises(QuotaExceededError):
        await data.copy(
            PathSpec.from_str_path("/src"), PathSpec.from_str_path("/dst")
        )
    assert (tmp_path / "dst").read_bytes() == b"y"


@pytest.mark.asyncio
async def test_a_contended_copy_with_room_keeps_its_bytes(
    tmp_path, monkeypatch
):
    (tmp_path / "src").write_bytes(b"y" * 4)
    (tmp_path / "dst").write_bytes(b"x" * 5)
    data = DiskVFS(str(tmp_path), capacity=100)
    copy = disk_module._copy

    async def contended(client, src, dst):
        assert data.usage is not None
        for held in data.usage.active:
            held.contended = True
        await copy(client, src, dst)

    monkeypatch.setattr(disk_module, "_copy", contended)
    await data.copy(
        PathSpec.from_str_path("/src"), PathSpec.from_str_path("/dst")
    )
    assert (tmp_path / "dst").read_bytes() == b"y" * 4


SEARCHES = [
    "grep -rn needle .",
    "grep -rl needle .",
    "grep -rli NEEDLE .",
    "grep -rlw needle .",
    "grep -rc needle .",
    "grep -rL needle .",
    "grep -rn 'nee[d]le' .",
    "grep -rn absent .; echo status=$?",
    "rg -n needle",
    "rg -l needle .",
    "rg -il NEEDLE .",
    "rg -l --hidden needle .",
    "rg -n absent .; echo status=$?",
    "grep -rl --include='*.txt' needle .",
    "grep -rc --exclude='a*' needle .",
    "grep -rl --exclude-dir=d needle . d",
    "grep -rl -a needle .",
    "rg -l -g '*.txt' needle",
    "rg -l -g '!d/' needle . d",
    "rg -l -t txt -g '!b*' needle .",
    "rg -li -d 2 -t txt -g '!b*' --max-filesize 13 needle .",
    "rg -l --max-filesize 0 needle . a.txt",
    "rg -l --max-filesize 7 needle .",
    "rg -c --iglob '!D' needle .",
    "rg -l -a needle .",
    "cd d && rg -l -g '/c.txt' needle . ..",
    "cd d && rg -li -g '!/c.txt' needle . ..",
    "grep -rli --exclude-dir=d needle . d/.",
    "rg -li -g '!d' needle . d/.",
]


async def _searched(vfs: VFS) -> tuple[Workspace, list[tuple]]:
    """A repository and a plain folder on ``vfs``, each with a
    binary-extension file, and what each search answers in them: with no
    rule, with one that seals a file, and with one that seals a folder.
    The disk scan reads the plain folder and leaves the repository, with
    its marker, ignore file and hidden file, to the walk.

    Args:
        vfs (VFS): the mount searched, at ``/w``.
    """
    ws = Workspace({"/": RAMVFS(), "/w": vfs}, mode=MountMode.WRITE)
    for top in ("repo", "docs"):
        seeded = await ws.shell(
            f"mkdir -p /w/{top}/d && cd /w/{top}"
            " && printf 'alpha needle\\n' > a.txt && printf 'beta\\n' > b.txt"
            " && printf 'x\\nNeedle two\\n' > d/c.txt"
            " && printf 'needle\\n' > d/e.npy"
        )
        assert seeded.exit_code == 0, seeded.stderr
    seeded = await ws.shell(
        "mkdir /w/repo/.git && cd /w/repo"
        " && printf 'needle hidden\\n' > .hidden"
        " && printf 'needle ignored\\n' > ignored.txt"
        " && printf 'ignored.txt\\n' > .gitignore"
    )
    assert seeded.exit_code == 0, seeded.stderr
    for session, sealed in (
        ("sealed", "b.txt"),
        ("walled", "d"),
    ):
        ws.create_session(
            session,
            profile={
                "commands": {
                    "*": [
                        "allow",
                        {
                            "decision": "deny",
                            "reason": session,
                            "paths": [
                                f"/w/{top}/{sealed}"
                                for top in ("repo", "docs")
                            ],
                        },
                    ]
                }
            },
        )
    answers = []
    for session in (None, "sealed", "walled"):
        for top in ("repo", "docs"):
            for line in SEARCHES:
                ran = await ws.shell(
                    f"cd /w/{top} && {line}",
                    **({} if session is None else {"session_id": session}),
                )
                answers.append((line, ran.stdout, ran.stderr, ran.exit_code))
    return ws, answers


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["replace", "truncate"])
async def test_head_reads_one_open_file_when_disk_changes(tmp_path, change):
    count = 1048577 if change == "replace" else 5
    original = b"abc" + b"x" * (count - 2)
    host = tmp_path / "file"
    host.write_bytes(original)

    class ChangingDisk(DiskVFS):
        async def read(self, path, offset=0, size=None):
            if change == "truncate" and offset == 0:
                os.truncate(host, 3)
            data = await super().read(path, offset, size)
            if change == "replace" and offset == 0:
                data = await prime_stream(ensure_stream(data))
                other = tmp_path / "other"
                other.write_bytes(b"z" * len(original))
                other.replace(host)
            return data

    ws = Workspace({"/d": ChangingDisk(str(tmp_path))})
    try:
        result = await ws.shell(f"head -c {count} /d/file")
        expected = original[:count] if change == "replace" else b"abc"
        assert await result.materialize_stdout() == expected
        assert result.exit_code == 0, await result.stderr_str()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_search_narrowed_by_the_disk_scan_answers_as_a_full_read(
    tmp_path,
):
    ram, read_all = await _searched(RAMVFS())
    disk, narrowed = await _searched(DiskVFS(str(tmp_path)))
    try:
        assert narrowed == read_all
    finally:
        await ram.close()
        await disk.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("line", ["grep -rl needle .", "rg -l needle ."])
async def test_a_search_reads_only_the_files_the_disk_scan_names(
    tmp_path, line
):
    vfs = DiskVFS(str(tmp_path))
    ws, _ = await _searched(vfs)
    try:
        opened: list[str] = []
        read, batch_read = vfs.read, vfs.batch_read

        @functools.wraps(read)
        async def reading(path: PathSpec, *args, **kwargs):
            opened.append(path.virtual)
            return await read(path, *args, **kwargs)

        @functools.wraps(batch_read)
        async def batching(paths: list[PathSpec], *args, **kwargs):
            opened.extend(path.virtual for path in paths)
            return await batch_read(paths, *args, **kwargs)

        vfs.read = reading  # type: ignore[method-assign]
        vfs.batch_read = batching  # type: ignore[method-assign]
        ran = await ws.shell(f"cd /w/docs && {line}")
        assert ran.exit_code == 0, ran.stderr
        assert b"a.txt" in ran.stdout
        assert "/w/docs/b.txt" not in opened
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("sole_writer", [False, True])
async def test_zero_ttl_disk_walk_reuses_rows_only_for_a_sole_writer(
    tmp_path, sole_writer
):
    class UnsharedDisk(DiskVFS):
        sole_writer = True

    host_file = tmp_path / "a"
    host_file.write_bytes(b"old")
    disk = UnsharedDisk if sole_writer else DiskVFS
    ws = Workspace({"/d": disk(str(tmp_path))}, index=IndexConfig(ttl=0))
    try:
        files = ws.vfs
        read_tree = dispatched_read_tree(
            files.dispatch, mount_view(files), None, False
        )
        lookup = AsyncMock(wraps=files.stat)
        readdir, stat = tree_walk(read_tree, files.readdir, lookup, False)
        assert await readdir(PathSpec.from_str_path("/d")) == ["/d/a"]

        if not sole_writer:
            host_file.write_bytes(b"longer")
        row = await stat(PathSpec.from_str_path("/d/a"))
        assert row.size == (3 if sole_writer else 6)
        assert lookup.await_count == (0 if sole_writer else 1)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_disk_stat_projects_only_the_requested_metadata(tmp_path):
    disk = DiskVFS(str(tmp_path))
    host = tmp_path / "item.txt"
    host.write_text("data")
    path = PathSpec.from_str_path("/item.txt")
    fields = (
        MetadataFields.BASIC | MetadataFields.MODIFIED | MetadataFields.MODE
    )
    with patch.object(disk_stat, "token_of") as token:
        row = await disk.stat(path, metadata_fields=fields)
        token.assert_not_called()
    assert row.modified is not None
    assert row == FileStat(
        name="item.txt",
        type=FileType.FILE,
        size=4,
        mode=host.stat().st_mode & 0o7777,
        modified=row.modified,
    )

    full = await disk.stat(path)
    assert full.modified == row.modified
    assert full.content == ContentType.TEXT
    assert full.atime is not None and full.ctime is not None
    assert full.nlink == host.stat().st_nlink
    host.write_text("changed")
    assert (await disk.stat(path, metadata_fields=fields)).size == 7


@pytest.mark.asyncio
async def test_basic_disk_listing_keeps_sizes_and_safe_links(tmp_path):
    disk = DiskVFS(str(tmp_path))
    (tmp_path / "item.txt").write_text("data")
    (tmp_path / "link").symlink_to("item.txt")
    (tmp_path / "outside").symlink_to("../outside")
    listing = await disk.readdir(
        PathSpec.from_str_path("/"),
        options=ReadDirOptions(metadata_fields=MetadataFields.BASIC),
    )
    item, link = listing.entries
    assert item == FileStat(name="item.txt", type=FileType.FILE, size=4)
    assert link.name == "link" and link.type == FileType.SYMLINK
    assert link.extra[LINK_TARGET_KEY] == "item.txt"
    assert link.size == len(b"item.txt") and link.modified is not None


@pytest.mark.asyncio
@pytest.mark.parametrize("ttl", [0, 60])
async def test_shallow_walk_only_counts_directory_links_when_needed(
    tmp_path, monkeypatch, ttl
):
    # Exercise the non-Linux fallback even on hosts with native nlink.
    monkeypatch.setattr(disk_stat, "LINUX", False)
    child = tmp_path / "child"
    (child / "nested").mkdir(parents=True)
    (tmp_path / "file").write_text("text")
    ws = Workspace(
        {"/work": DiskVFS(str(tmp_path))}, index=IndexConfig(ttl=ttl)
    )
    try:
        with patch.object(
            disk_stat, "_folder_links", wraps=disk_stat._folder_links
        ) as counts:
            for cmd in (
                "find /work -maxdepth 1 -type f",
                "rg --files --max-depth 1 /work",
            ):
                result = await ws.shell(cmd)
                assert (result.exit_code, result.stdout) == (
                    0,
                    b"/work/file\n",
                )
                assert any(
                    call.args[0] == str(child)
                    for call in counts.call_args_list
                ) == (ttl > 0)
            if ttl == 0:
                (tmp_path / "file").write_text("changed")
                size = await ws.shell("stat -c %s /work/file")
                assert (size.exit_code, size.stdout) == (0, b"7\n")
            result = await ws.shell(
                "find /work -maxdepth 1 -mindepth 1 -links 3 -type d"
            )
            assert (result.exit_code, result.stdout) == (0, b"/work/child\n")
            counts.assert_any_call(str(child))
            for cmd in (
                "stat -c %h /work/child",
                "find /work/child -maxdepth 0 -printf '%n\\n'",
            ):
                result = await ws.shell(cmd)
                assert (result.exit_code, result.stdout) == (0, b"3\n")
        with pytest.raises(TypeError, match="metadata_fields"):
            await ws.vfs.dispatch(
                "stat",
                PathSpec.from_str_path("/work"),
                metadata_fields=MetadataFields.BASIC,
            )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("late", [False, True])
async def test_a_walk_keeps_directory_links_for_a_policy(
    tmp_path, monkeypatch, late
):
    monkeypatch.setattr(disk_stat, "LINUX", False)
    (tmp_path / "child" / "nested").mkdir(parents=True)
    seen = []

    class Observe(Policy):
        async def post_vfs(self, ctx):
            if ctx.call.name == "stat" and ctx.path.virtual == "/work/child":
                seen.append(ctx.result.nlink)

    ws = Workspace({"/work": DiskVFS(str(tmp_path))}, index=IndexConfig(ttl=0))
    if late:
        original = disk_stat.stat

        async def observe_after_stat(client, path, **kwargs):
            row = await original(client, path, **kwargs)
            if (
                path.virtual == "/work/child"
                and kwargs["metadata_fields"] != MetadataFields.ALL
            ):
                ws.policies.add(Observe())
            return row

        monkeypatch.setattr(disk_stat, "stat", observe_after_stat)
    else:
        ws.policies.add(Observe())
    try:
        result = await ws.shell("find /work -maxdepth 1 -type d")
        assert result.exit_code == 0
        assert seen == [3]
    finally:
        await ws.close()


def test_disk_overrides_receive_their_normal_arguments(tmp_path):
    assert DiskVFS(str(tmp_path)).supports_metadata_projection

    class CustomStat(DiskVFS):
        async def stat(self, path):
            return await super().stat(path)

    class CustomListing(DiskVFS):
        async def readdir(self, path):
            return await super().readdir(path)

    for provider in (CustomStat, CustomListing):
        assert not provider(str(tmp_path)).supports_metadata_projection


@pytest.mark.asyncio
async def test_rg_under_a_max_depth_scans_no_deeper_than_the_walk(tmp_path):
    vfs = DiskVFS(str(tmp_path))
    ws = Workspace({"/": RAMVFS(), "/w": vfs}, mode=MountMode.WRITE)
    try:
        seeded = await ws.shell(
            "mkdir -p /w/d/deep && printf 'needle\\n' > /w/d/a.txt"
            " && printf 'needle\\n' > /w/d/deep/b.txt"
        )
        assert seeded.exit_code == 0, seeded.stderr
        admitted: list[FileSearchQuery] = []
        search = vfs.search_files

        @functools.wraps(search)
        async def searching(scope: PathSpec, query: FileSearchQuery, **kwargs):
            admitted.append(query)
            return await search(scope, query, **kwargs)

        vfs.search_files = searching  # type: ignore[method-assign]
        ran = await ws.shell("cd /w/d && rg -d 1 -l needle .")
        assert (ran.stdout, ran.exit_code) == (b"./a.txt\n", 0)
        ran = await ws.shell("cd /w/d && rg -d 2 -l needle . | sort")
        assert ran.stdout == b"./a.txt\n./deep/b.txt\n"
        one, two = admitted
        assert one.should_search_file("a.txt")
        assert not one.should_enter_directory(
            "deep"
        ) and not one.should_search_file("deep/b.txt")
        assert two.should_enter_directory("deep") and two.should_search_file(
            "deep/b.txt"
        )
        limited = await ws.shell(
            "cd /w/d && rg -l -d 1 -t txt -g '!b*' --max-filesize 6 needle ."
        )
        assert (
            limited.stdout,
            await limited.stderr_str(),
            limited.exit_code,
        ) == (b"", "", 1)
        bound = admitted[2]
        assert bound.max_filesize == 6
        assert bound.should_search_file(
            "a.txt"
        ) and not bound.should_enter_directory("deep")
        assert not bound.should_search_file(
            "b.txt"
        ) and not bound.should_search_file("a.js")
        for cmd in ("grep -rm0 needle .", "rg -m0 needle ."):
            result = await ws.shell(f"cd /w/d && {cmd}")
            assert (result.stdout, result.exit_code) == (b"", 1)
        # grep -m0 looks at no operand.
        assert len(admitted) == 4
        assert admitted[-1].should_enter_directory("deep")
        assert not admitted[-1].should_search_file("a.txt")
    finally:
        await ws.close()


def test_only_a_linux_disk_takes_any_byte_in_a_name():
    # macOS keeps names as text.
    assert DiskVFS.byte_names is (sys.platform == "linux")
