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
import os
import tracemalloc
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import pytest
from dulwich import porcelain
from dulwich.object_format import SHA1
from dulwich.objects import hex_to_sha
from dulwich.pack import OFS_DELTA, Pack, write_pack_index, write_pack_objects
from dulwich.repo import Repo

from mirage.commands.cli.builtin.git import (
    GIT,
    lazyfile,
    objects,
    revparse,
    seen,
)
from mirage.commands.cli.builtin.git.constants import PACK_BLOCK
from mirage.commands.cli.builtin.git.errors import GitError
from mirage.commands.cli.builtin.git.objects import (
    LARGE_OFFSET,
    LooseObjects,
    add_shallow,
    load_object_store,
    load_packs,
)
from mirage.types import PathSpec
from mirage.vfs.disk import DiskVFS
from mirage.workspace import Workspace
from mirage.workspace.files import Files

from .conftest import (
    AUTHOR,
    GITDIR,
    MOUNT,
    commit_file,
    mounted,
    mounted_rw,
    pack_everything,
)


async def loose_of(workspace) -> LooseObjects:
    """A loose-object reader bound to the running loop.

    Args:
        workspace (Workspace): the workspace under test.
    """
    return LooseObjects(workspace.vfs, GITDIR, asyncio.get_running_loop())


@pytest.mark.asyncio
async def test_loose_ids_are_listed_without_reading_bodies(workspace):
    loose = await loose_of(workspace)
    ids = await asyncio.to_thread(lambda: list(loose.ids()))
    assert ids
    assert all(len(sha) == 40 for sha in ids)


@pytest.mark.asyncio
async def test_a_loose_object_is_fetched_by_id(workspace):
    loose = await loose_of(workspace)
    ids = await asyncio.to_thread(lambda: list(loose.ids()))
    obj = await asyncio.to_thread(loose.get, ids[0])
    assert obj is not None
    assert obj.id == ids[0]


@pytest.mark.asyncio
async def test_an_absent_id_reads_as_absent_rather_than_raising(workspace):
    loose = await loose_of(workspace)
    assert await asyncio.to_thread(loose.get, b"0" * 40) is None


@pytest.mark.asyncio
async def test_pack_directory_is_empty_before_packing(workspace):
    packs = await load_packs(workspace.vfs, GITDIR, asyncio.get_running_loop())
    assert packs == []


@pytest.mark.asyncio
async def test_packed_objects_are_served_from_the_pack(repo_path, workspace):
    pack_everything(repo_path)
    with mounted(repo_path) as packed_ws:
        packs = await load_packs(
            packed_ws.vfs, GITDIR, asyncio.get_running_loop()
        )
        assert len(packs) == 1
        assert await asyncio.to_thread(len, packs[0]) > 0


@pytest.mark.asyncio
async def test_the_store_serves_the_same_objects_either_way(
    repo_path, workspace
):
    before = await load_object_store(workspace.vfs, GITDIR)
    shas = await asyncio.to_thread(lambda: set(before))
    # Read them out before packing, not after: a lazy store reflects
    # what is on the backend now, and packing deletes the loose files.
    raws = {}
    for sha in shas:
        raws[sha] = await asyncio.to_thread(before.get_raw, sha)
    pack_everything(repo_path)
    with mounted(repo_path) as packed_ws:
        after = await load_object_store(packed_ws.vfs, GITDIR)
        assert await asyncio.to_thread(lambda: set(after)) == shas
        for sha in shas:
            assert await asyncio.to_thread(after.get_raw, sha) == raws[sha]


@pytest.mark.asyncio
async def test_missing_object_raises_key_error(workspace):
    store = await load_object_store(workspace.vfs, GITDIR)
    with pytest.raises(KeyError):
        await asyncio.to_thread(store.get_raw, b"0" * 40)


@pytest.mark.asyncio
async def test_contains_loose_distinguishes_the_two_forms(
    repo_path, workspace
):
    store = await load_object_store(workspace.vfs, GITDIR)
    sha = (await asyncio.to_thread(lambda: list(store)))[0]
    assert await asyncio.to_thread(store.contains_loose, sha)
    pack_everything(repo_path)
    with mounted(repo_path) as packed_ws:
        packed = await load_object_store(packed_ws.vfs, GITDIR)
        assert not await asyncio.to_thread(packed.contains_loose, sha)
        assert await asyncio.to_thread(lambda: sha in packed)


@pytest.mark.asyncio
async def test_prefix_search_narrows_to_one_fanout_directory(workspace):
    # The inherited iter_prefix walks the whole store, which on a lazy
    # database means fetching every object to resolve an abbreviated id.
    store = await load_object_store(workspace.vfs, GITDIR)
    sha = (await asyncio.to_thread(lambda: list(store)))[0]
    found = await asyncio.to_thread(lambda: list(store.iter_prefix(sha[:7])))
    assert sha in found


@pytest.mark.asyncio
async def test_prefix_search_finds_packed_ids_too(repo_path, workspace):
    store = await load_object_store(workspace.vfs, GITDIR)
    sha = (await asyncio.to_thread(lambda: list(store)))[0]
    pack_everything(repo_path)
    with mounted(repo_path) as packed_ws:
        packed = await load_object_store(packed_ws.vfs, GITDIR)
        found = await asyncio.to_thread(
            lambda: list(packed.iter_prefix(sha[:7]))
        )
    assert sha in found


@pytest.mark.parametrize("width", [1, 2, 3, 7, 40])
@pytest.mark.asyncio
async def test_packed_prefix_search_reads_the_fanout_bucket(
    repo_path, workspace, width
):
    # The pack half answers from the index's fan-out bucket, odd-length
    # prefixes included, and finds exactly what a full walk finds.
    pack_everything(repo_path)
    with mounted(repo_path) as packed_ws:
        packed = await load_object_store(packed_ws.vfs, GITDIR)
        every = await asyncio.to_thread(lambda: list(packed))
        prefix = every[0][:width]
        found = await asyncio.to_thread(
            lambda: sorted(packed.iter_prefix(prefix))
        )
    assert found == sorted(oid for oid in every if oid.startswith(prefix))


@pytest.mark.asyncio
async def test_a_prefix_search_never_walks_a_whole_pack(
    repo_path, workspace, monkeypatch
):
    # One search per abbreviated id: walking every packed id each time
    # made a verbose listing of many branches quadratic.
    pack_everything(repo_path)
    with mounted(repo_path) as packed_ws:
        packed = await load_object_store(packed_ws.vfs, GITDIR)
        sha = (await asyncio.to_thread(lambda: list(packed)))[0]

        def walked(self):
            raise AssertionError("walked every id in the pack")

        monkeypatch.setattr(Pack, "__iter__", walked)
        found = await asyncio.to_thread(
            lambda: list(packed.iter_prefix(sha[:4]))
        )
    assert sha in found


@pytest.mark.parametrize("prefix", [b"zz", b"ABCD", b"g1"])
@pytest.mark.asyncio
async def test_a_prefix_that_is_not_lowercase_hex_names_nothing(
    repo_path, workspace, prefix
):
    pack_everything(repo_path)
    with mounted(repo_path) as packed_ws:
        packed = await load_object_store(packed_ws.vfs, GITDIR)
        found = await asyncio.to_thread(
            lambda: list(packed.iter_prefix(prefix))
        )
    assert found == []


@pytest.mark.asyncio
async def test_a_shallow_commit_reads_parentless_with_its_bytes_kept(
    repo_path, workspace
):
    with Repo(str(repo_path)) as disk:
        head = disk.head()
        parent = disk[head].parents[0]
    (repo_path / ".git" / "shallow").write_bytes(head + b"\n")
    store = await load_object_store(workspace.vfs, GITDIR)
    commit = await asyncio.to_thread(store.__getitem__, head)
    _, raw = await asyncio.to_thread(store.get_raw, head)
    assert commit.parents == []
    assert commit.id == head
    assert commit.as_raw_string() == raw
    assert b"parent " + parent in raw


@pytest.mark.asyncio
async def test_side_by_side_shallow_updates_keep_every_cut(repo_path):
    first, second = "1" * 40, "2" * 40
    with mounted_rw(repo_path) as ws:
        await asyncio.gather(
            add_shallow(ws.vfs, GITDIR, (first,)),
            add_shallow(ws.vfs, GITDIR, (second,)),
        )
    shallow = (repo_path / ".git" / "shallow").read_text()
    assert shallow == f"{first}\n{second}\n"


class StalledFiles:
    """Files whose reads never answer, a mount stuck mid-request."""

    async def read(self, path):
        await asyncio.Event().wait()


@pytest.mark.asyncio
async def test_a_stalled_shallow_update_holds_up_no_other_repository(
    repo_path,
):
    other = PathSpec.from_str_path("/elsewhere/.git")
    stalled = asyncio.create_task(
        add_shallow(StalledFiles(), other, ("1" * 40,))
    )
    await asyncio.sleep(0)
    with mounted_rw(repo_path) as ws:
        await asyncio.wait_for(add_shallow(ws.vfs, GITDIR, ("2" * 40,)), 5)
    stalled.cancel()
    assert (repo_path / ".git" / "shallow").read_text() == "2" * 40 + "\n"


BIG_BLOB = 4 * 1024 * 1024
HEADER = 12
TRAILER = 20


@pytest.fixture
def big_packed(tmp_path: Path) -> Path:
    """A packed repository whose first commit holds 4 MiB that zlib
    cannot shrink, under six small commits.

    Args:
        tmp_path (Path): pytest temporary directory.
    """
    path = tmp_path / "big"
    path.mkdir()
    Repo.init(str(path), default_branch=b"refs/heads/main").close()
    (path / "big.bin").write_bytes(os.urandom(BIG_BLOB))
    porcelain.add(str(path), paths=[str(path / "big.bin")])
    porcelain.commit(
        str(path), message=b"big", author=AUTHOR, committer=AUTHOR
    )
    for i in range(6):
        commit_file(path, "small.txt", f"{i}\n", f"small {i}")
    pack_everything(path)
    return path


@contextmanager
def git_on(repo: Path, max_memory: int | None = None) -> Iterator[Workspace]:
    """A workspace with the repository mounted and ``git`` installed.

    Args:
        repo (Path): the repository's working tree.
        max_memory (int | None): the workspace's cap, None for the
            default.
    """
    caps = {} if max_memory is None else {"max_memory": max_memory}
    with Workspace({MOUNT: DiskVFS(root=str(repo))}, **caps) as ws:
        ws.register_cli("git", GIT)
        yield ws


def pack_of(repo: Path) -> Path:
    """The one packfile of a packed repository.

    Args:
        repo (Path): the repository's working tree.
    """
    (found,) = (repo / ".git" / "objects" / "pack").glob("*.pack")
    return found


@pytest.fixture
def pack_reads(monkeypatch) -> list[tuple[int, int]]:
    """Every read of a ``.pack`` path through the session's files, as
    (offset, bytes returned).

    Args:
        monkeypatch (MonkeyPatch): pytest patcher.
    """
    reads: list[tuple[int, int]] = []
    original = Files.read

    async def counting(self, path, offset=0, size=None, *args, **kwargs):
        data = await original(self, path, offset, size, *args, **kwargs)
        name = path.virtual if isinstance(path, PathSpec) else path
        if name.endswith(".pack"):
            reads.append((offset, len(data)))
        return data

    monkeypatch.setattr(Files, "read", counting)
    return reads


def deltified(repo: Path) -> None:
    """Replace every loose object with one pack of deltas against each
    other, ids sorted into its index.

    Args:
        repo (Path): the repository's working tree.
    """
    with Repo(str(repo)) as disk:
        found = [disk.object_store[oid] for oid in disk.object_store]
    root = repo / ".git" / "objects"
    with open(root / "pack" / "staged.pack", "wb") as f:
        entries, checksum = write_pack_objects(
            f, [(obj, None) for obj in found], SHA1, deltify=True
        )
    name = f"pack-{checksum.hex()}"
    (root / "pack" / "staged.pack").rename(root / "pack" / f"{name}.pack")
    with open(root / "pack" / f"{name}.idx", "wb") as f:
        write_pack_index(
            f,
            sorted((oid, at, crc) for oid, (at, crc) in entries.items()),
            checksum,
        )
    for obj in found:
        hexid = obj.id.decode()
        (root / hexid[:2] / hexid[2:]).unlink()


@pytest.mark.asyncio
@pytest.mark.parametrize("large", [LARGE_OFFSET, 1])
async def test_every_object_of_a_delta_pack_reads_back_whole(
    tmp_path, monkeypatch, large
):
    monkeypatch.setattr(objects, "LARGE_OFFSET", large)
    path = tmp_path / "deltas"
    path.mkdir()
    Repo.init(str(path), default_branch=b"refs/heads/main").close()
    text = "".join(f"line {i}\n" for i in range(300))
    for i in range(12):
        text += f"more {i}\n"
        commit_file(path, "f.txt", text, f"c{i}")
    with Repo(str(path)) as disk:
        want = {
            oid: disk.object_store.get_raw(oid) for oid in disk.object_store
        }
    deltified(path)
    with mounted(path) as ws:
        store = await load_object_store(ws.vfs, GITDIR)
        (pack,) = store._packs
        kinds = await asyncio.to_thread(
            lambda: [
                pack.data.get_unpacked_object_at(
                    pack.index.object_offset(hex_to_sha(oid))
                ).pack_type_num
                for oid in want
            ]
        )
        got = {
            oid: await asyncio.to_thread(store.get_raw, oid)
            for oid in reversed(list(want))
        }
    assert OFS_DELTA in kinds
    assert got == want


@pytest.mark.asyncio
async def test_a_pack_too_short_for_its_header_and_trailer_is_refused(
    repo_path,
):
    pack_everything(repo_path)
    pack = pack_of(repo_path)
    pack.unlink()
    pack.write_bytes(b"PACK")
    with mounted(repo_path) as ws:
        with pytest.raises(GitError, match="truncated pack"):
            await load_object_store(ws.vfs, GITDIR)


@pytest.mark.asyncio
async def test_opening_a_pack_reads_only_its_header_and_trailer(
    big_packed, pack_reads
):
    size = pack_of(big_packed).stat().st_size
    with mounted(big_packed) as ws:
        store = await load_object_store(ws.vfs, GITDIR)
    assert store.packed_count > 0
    assert sorted(pack_reads) == [(0, HEADER), (size - TRAILER, TRAILER)]


@pytest.mark.asyncio
async def test_rev_parse_reads_one_block_past_header_and_trailer(
    big_packed, pack_reads
):
    size = pack_of(big_packed).stat().st_size
    with git_on(big_packed) as ws:
        result = await ws.shell("git -C /repo rev-parse HEAD")
    assert result.exit_code == 0
    opened = [(0, HEADER), (size - TRAILER, TRAILER)]
    (block,) = (read for read in pack_reads if read not in opened)
    assert block[0] % PACK_BLOCK == 0 and block[1] <= PACK_BLOCK


@pytest.mark.asyncio
async def test_log_reads_a_few_blocks_not_the_pack(big_packed, pack_reads):
    with git_on(big_packed) as ws:
        result = await ws.shell("git -C /repo log -5 --format=%s")
    assert result.exit_code == 0
    assert result.stdout.decode().split("\n")[:5] == [
        f"small {i}" for i in range(5, 0, -1)
    ]
    assert len(pack_reads) <= 8
    assert sum(size for _, size in pack_reads) <= 256 * 1024


@pytest.mark.asyncio
async def test_log_holds_no_whole_pack_under_a_small_max_memory(
    big_packed,
):
    cap = 2 * 1024 * 1024
    assert pack_of(big_packed).stat().st_size > cap
    with git_on(big_packed, cap) as ws:
        tracemalloc.start()
        try:
            result = await ws.shell("git -C /repo log -5 --format=%s")
            _, peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
    assert result.exit_code == 0
    assert peak < cap


@pytest.mark.asyncio
async def test_no_git_bridge_call_runs_on_the_loop_thread(
    big_packed, monkeypatch
):
    on_loop: list[str] = []
    for module in (lazyfile, objects, revparse, seen):
        original = module.run_async_from_sync

        def recording(awaitable, loop=None, _original=original):
            if asyncio._get_running_loop() is not None:
                on_loop.append(getattr(awaitable, "__qualname__", "?"))
            return _original(awaitable, loop)

        monkeypatch.setattr(module, "run_async_from_sync", recording)
    with git_on(big_packed) as ws:
        for line in ("rev-parse HEAD", "log -5 --format=%s"):
            result = await ws.shell(f"git -C /repo {line}")
            assert result.exit_code == 0
    assert on_loop == []
