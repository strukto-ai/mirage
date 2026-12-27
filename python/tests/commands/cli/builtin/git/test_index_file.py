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
from pathlib import Path

import pytest
from dulwich.index import ConflictedIndexEntry, Index, IndexEntry

from mirage.commands.cli.builtin.git.index_file import (
    displaced,
    read_index,
    unchanged,
    with_fingerprint,
    write_index,
)
from mirage.commands.cli.builtin.git.types import IndexState
from mirage.types import FileStat, FileType
from tests.commands.cli.builtin.git.conftest import odd_names

from .conftest import GITDIR, LOCATION


@pytest.mark.asyncio
async def test_the_index_lists_what_was_committed(workspace):
    state = await read_index(workspace.vfs, GITDIR)
    assert sorted(state.entries) == [b"a.txt", b"b.txt"]


@pytest.mark.asyncio
async def test_each_entry_carries_the_blob_it_staged(workspace):
    state = await read_index(workspace.vfs, GITDIR)
    entry = state.entries[b"a.txt"]
    assert len(entry.sha) == 40
    assert entry.size == len("one changed\n")


@pytest.mark.asyncio
async def test_a_repository_with_no_index_yet_is_empty_not_broken(
    workspace, repo_path: Path
):
    # `git init` writes no index until the first `git add`, and every
    # path is then untracked, which an empty table already says.
    (repo_path / ".git" / "index").unlink()
    state = await read_index(workspace.vfs, GITDIR)
    assert state.entries == {}
    assert state.conflicts == {}


@pytest.mark.asyncio
async def test_a_merge_head_is_what_marks_a_merge_in_progress(
    workspace, repo_path: Path
):
    assert not (await read_index(workspace.vfs, GITDIR)).merging
    (repo_path / ".git" / "MERGE_HEAD").write_bytes(b"0" * 40 + b"\n")
    assert (await read_index(workspace.vfs, GITDIR)).merging


@pytest.mark.asyncio
async def test_conflicted_paths_are_carried_apart(workspace, repo_path: Path):
    # A conflicted path holds no ordinary entry, so folding it in with
    # the rest would make it compare equal to nothing and vanish from
    # the report while git is refusing to commit because of it.
    index = Index(str(repo_path / ".git" / "index"))
    staged = index[b"a.txt"]
    assert isinstance(staged, IndexEntry)
    index[b"a.txt"] = ConflictedIndexEntry(
        ancestor=staged, this=staged, other=staged
    )
    index.write()
    state = await read_index(workspace.vfs, GITDIR)
    assert b"a.txt" not in state.entries
    assert b"a.txt" in state.conflicts


ENTRY = IndexEntry(
    ctime=0,
    mtime=0,
    dev=0,
    ino=0,
    mode=0o100644,
    uid=0,
    gid=0,
    size=3,
    sha=b"0" * 40,
)


@pytest.mark.asyncio
async def test_a_broken_index_is_refused_in_git_words():
    # Pinned against git 2.50.1.
    async with odd_names() as shell:

        async def broken(edit: str) -> tuple[int, bytes, bytes]:
            await shell(f"cd /r/a; cp .git/index keep; {edit}")
            answer = await shell("git status -s")
            await shell("mv keep .git/index")
            return answer

        tail = "tail -c +5 keep; } > .git/index"
        assert await broken("{ printf XIRC; " + tail) == (
            128,
            b"",
            b"error: bad signature 0x58495243\nfatal: index file corrupt\n",
        )
        tail = "tail -c +9 keep; } > .git/index"
        assert await broken("{ printf 'DIRC\\0\\0\\0\\x09'; " + tail) == (
            128,
            b"",
            b"error: bad index version 9\nfatal: index file corrupt\n",
        )
        assert await broken("head -c 20 keep > .git/index") == (
            128,
            b"",
            b"fatal: .git/index: index file smaller than expected\n",
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("entries", [{b"a.txt": ENTRY}, {}])
async def test_a_written_index_ends_with_the_checksum_of_what_is_before_it(
    git_rw, repo_path: Path, entries: dict[bytes, IndexEntry]
):
    state = IndexState(entries=entries, conflicts={}, merging=False)
    await write_index(git_rw.vfs, LOCATION, state)
    data = (repo_path / ".git" / "index").read_bytes()
    assert data[-20:] == hashlib.sha1(data[:-20]).digest()
    assert list((await read_index(git_rw.vfs, GITDIR)).entries) == list(
        entries
    )


@pytest.mark.parametrize(
    "held, staged, taken",
    [
        ([b"d/c", b"d/e/f", b"d.c", b"da"], [b"d"], {b"d/c", b"d/e/f"}),
        ([b"d", b"a"], [b"d/e/f"], {b"d"}),
        ([b"d", b"d/c"], [b"d", b"d/c"], set()),
        ([b"d/c"], [b"d/e"], set()),
        ([b"a"], [b"a", b"d", b"d/c"], {b"d"}),
    ],
)
def test_a_new_path_takes_the_place_of_an_entry_above_or_below_it(
    held: list[bytes], staged: list[bytes], taken: set[bytes]
):
    assert displaced(LOCATION, held, staged) == taken


def _stat(fingerprint: str | None) -> FileStat:
    return FileStat(
        name="a.txt", size=3, type=FileType.FILE, fingerprint=fingerprint
    )


def test_an_entry_keeping_a_fingerprint_finds_the_file_unchanged_by_it():
    kept = with_fingerprint(ENTRY, _stat("1:100.000000001"))
    assert (kept.dev, kept.ino) != (0, 0)
    assert unchanged(kept, _stat("1:100.000000001"))
    assert not unchanged(kept, _stat("1:100.000000002"))


def test_a_file_the_mount_fingerprints_not_is_never_unchanged_unread():
    assert with_fingerprint(ENTRY, _stat(None)) == ENTRY
    assert not unchanged(ENTRY, _stat("1:100.000000001"))
    assert not unchanged(with_fingerprint(ENTRY, _stat("x")), _stat(None))


def test_an_entry_keeps_the_same_two_numbers_typescript_keeps():
    # An index one host writes, the other reads: both take the first eight
    # bytes of the fingerprint's SHA-1 as dev and ino.
    kept = with_fingerprint(ENTRY, _stat("1:100.000000001"))
    assert (kept.dev, kept.ino) == (0x1C236B98, 0x703AC08A)


@pytest.mark.asyncio
async def test_a_name_that_is_not_utf8_is_kept_and_shown_by_its_bytes():
    async with odd_names() as shell:
        assert await shell("cd /r/a; git ls-files; git status -s") == (
            0,
            b'a.txt\n"d/\\377"\n"e\\377/q"\nz.txt\n',
            b"",
        )
        assert await shell("echo y >> $'d/\\xff'; git status -s") == (
            0,
            b' M "d/\\377"\n',
            b"",
        )
        assert await shell("git rm -q -f $'d/\\xff'; git status -s") == (
            0,
            b'D  "d/\\377"\n',
            b"",
        )
