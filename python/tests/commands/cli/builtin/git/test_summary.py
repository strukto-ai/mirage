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

import pytest
from dulwich.object_store import BaseObjectStore, MemoryObjectStore
from dulwich.objects import Commit

from mirage.commands.cli.builtin.git.summary import (
    diffstat,
    report,
    stat_line,
    stat_table,
)
from mirage.commands.cli.builtin.git.types import DiffStat
from tests.commands.cli.builtin.git.conftest import blobs as store_with

MODE = 0o100644
EXECUTABLE = 0o100755

Tree = dict[bytes, tuple[int, bytes]]


def total_changes(
    store: BaseObjectStore, before: Tree, after: Tree
) -> tuple[int, int]:
    """The line totals the commit report sums out of the diffstat.

    Args:
        store (BaseObjectStore): the object database.
        before (Tree): the parent tree, path to (mode, blob id).
        after (Tree): the new tree, path to (mode, blob id).
    """
    stats = diffstat(store, before, after)
    return (
        sum(stat.insertions for stat in stats),
        sum(stat.deletions for stat in stats),
    )


def pinned_commit(message: bytes) -> Commit:
    """A minimal commit whose id is stable enough to print.

    Args:
        message (bytes): the commit message.
    """
    commit = Commit()
    commit.tree = b"a" * 40
    commit.author = commit.committer = b"T <t@example.com>"
    commit.author_time = commit.commit_time = 0
    commit.author_timezone = commit.commit_timezone = 0
    commit.message = message
    return commit


# Each row is (files, insertions, deletions, the line git prints).
# Pinned against git 2.47, including the empty-file commit that proves
# both zero clauses survive when neither has anything to say.
LINES = [
    (1, 2, 0, " 1 file changed, 2 insertions(+)"),
    (1, 0, 1, " 1 file changed, 1 deletion(-)"),
    (2, 3, 0, " 2 files changed, 3 insertions(+)"),
    (1, 1, 1, " 1 file changed, 1 insertion(+), 1 deletion(-)"),
    (1, 0, 0, " 1 file changed, 0 insertions(+), 0 deletions(-)"),
]


@pytest.mark.parametrize("files,plus,minus,expected", LINES)
def test_the_stat_line_matches_git(files, plus, minus, expected):
    assert stat_line(files, plus, minus) == expected


def test_a_new_file_counts_every_line_as_an_insertion():
    store, (sha,) = store_with(b"one\ntwo\n")
    assert total_changes(store, {}, {b"a.txt": (MODE, sha)}) == (2, 0)


def test_a_removed_file_counts_every_line_as_a_deletion():
    store, (sha,) = store_with(b"one\ntwo\n")
    assert total_changes(store, {b"a.txt": (MODE, sha)}, {}) == (0, 2)


def test_an_appended_line_is_one_insertion():
    store, (old, new) = store_with(b"one\n", b"one\ntwo\n")
    assert total_changes(
        store, {b"a.txt": (MODE, old)}, {b"a.txt": (MODE, new)}
    ) == (1, 0)


def test_a_rewritten_line_is_one_of_each():
    store, (old, new) = store_with(b"one\n", b"uno\n")
    assert total_changes(
        store, {b"a.txt": (MODE, old)}, {b"a.txt": (MODE, new)}
    ) == (1, 1)


def test_an_unchanged_path_is_never_read():
    # Same blob on both sides, so there is nothing to diff and the
    # comparison must not reach for the object at all.
    assert total_changes(
        MemoryObjectStore(),
        {b"a.txt": (MODE, b"a" * 40)},
        {b"a.txt": (MODE, b"a" * 40)},
    ) == (0, 0)


def test_report_prints_the_title_then_the_changes():
    commit = pinned_commit(b"add binary\n\nbody")
    shown = commit.id.decode()[:7]
    out = report(commit, "main", b" 1 file changed\n", shown, False)
    assert out == f"[main {shown}] add binary\n 1 file changed\n".encode()


def test_report_marks_a_root_commit_and_a_detached_head():
    commit = pinned_commit(b"first")
    shown = commit.id.decode()[:7]
    assert (
        report(commit, None, b"", shown, True)
        == f"[detached HEAD (root-commit) {shown}] first\n".encode()
    )


def entry_stat(path: str, insertions: int, deletions: int) -> DiffStat:
    return DiffStat(
        path=path,
        insertions=insertions,
        deletions=deletions,
        binary=False,
        old_size=0,
        new_size=0,
    )


def test_diffstat_counts_lines_binaries_and_mode_changes():
    store, (old, new, bin_id) = store_with(
        b"one\n", b"one changed\n", b"\x00\x01binary"
    )
    before = {b"a.txt": (MODE, old), b"tool": (MODE, old)}
    after = {
        b"a.txt": (MODE, new),
        b"tool": (EXECUTABLE, old),
        b"blob.bin": (MODE, bin_id),
    }
    stats = diffstat(store, before, after)
    assert [(s.path, s.insertions, s.deletions, s.binary) for s in stats] == [
        ("a.txt", 1, 1, False),
        ("blob.bin", 0, 0, True),
        ("tool", 0, 0, False),
    ]
    assert stats[1].new_size == len(b"\x00\x01binary")


# The geometry rows are pinned against git 2.50.1 (scratch repo, piped
# output): scaling at 21 graph columns, left elision at a component
# boundary, the bare `| 0` mode-only row, and the Bin byte report.
def test_stat_table_matches_gits_scaled_layout():
    stats = [
        DiffStat("bin.dat", 0, 0, True, 0, 100),
        DiffStat(
            "deep/nested/dir/structure/a_rather_long_file_name_here.txt",
            150,
            0,
            False,
            0,
            0,
        ),
        DiffStat("new.txt", 3, 0, False, 0, 0),
        DiffStat("small.txt", 195, 0, False, 0, 0),
        DiffStat("tiny.txt", 0, 1, False, 0, 0),
    ]
    assert stat_table(stats) == [
        " bin.dat                                            |"
        " Bin 0 -> 100 bytes",
        " .../dir/structure/a_rather_long_file_name_here.txt |"
        " 150 ++++++++++++++++",
        " new.txt                                            |   3 +",
        " small.txt                                          |"
        " 195 +++++++++++++++++++++",
        " tiny.txt                                           |   1 -",
        " 5 files changed, 348 insertions(+), 1 deletion(-)",
    ]


def test_stat_table_unscaled_when_the_graph_fits():
    assert stat_table([entry_stat("a.txt", 1, 1)]) == [
        " a.txt | 2 +-",
        " 1 file changed, 1 insertion(+), 1 deletion(-)",
    ]


def test_stat_table_keeps_the_bytes_of_a_cut_character():
    # git 2.47.3, core.quotePath=false: a name of 40 wide characters cut
    # 11 bytes in starts with the last byte of the 4th, kept as it is.
    rows = stat_table([entry_stat("\u754c" * 40, 1, 0)])
    assert rows[0] == " ...\udc8c" + "\u754c" * 36 + " | 1 +"
    assert (
        rows[0].encode("utf-8", "surrogateescape")[:8]
        == b" ...\x8c\xe7\x95\x8c"
    )


def test_stat_table_mode_only_row_has_no_graph():
    assert stat_table([entry_stat("new.txt", 0, 0)]) == [
        " new.txt | 0",
        " 1 file changed, 0 insertions(+), 0 deletions(-)",
    ]


# Tables measured with git 2.50.1 and 2.47.3 (`git diff --stat=<width>`,
# piped): each case's FileStats and the rows git prints at each width.
STAT_PROBES = {
    # graphs scaled into a narrow share, the smaller side first
    "scaled": (
        [
            DiffStat(
                "apefca_/ivayfzwv/l/xuc/iw",
                99,
                1,
                False,
                0,
                0,
            ),
            DiffStat(
                "mgd_kybwafn/kciklieqza-/prpokhw_lq/qkafb",
                53,
                33,
                False,
                0,
                0,
            ),
            DiffStat(
                "vzgyn/ytbi-ql/usunncxtsgw",
                5,
                3,
                False,
                0,
                0,
            ),
        ],
        {
            40: [
                " apefca_/ivayfzwv/l/xuc/iw | 100 +++++-",
                " .../prpokhw_lq/qkafb      |  86 +++--",
                " vzgyn/ytbi-ql/usunncxtsgw |   8 +-",
                " 3 files changed, 157 insertions(+), 37 deletions(-)",
            ],
            80: [
                " apefca_/ivayfzwv/l/xuc/iw                | 100"
                " ++++++++++++++++++++++++++++++-",
                " mgd_kybwafn/kciklieqza-/prpokhw_lq/qkafb |  86"
                " ++++++++++++++++----------",
                " vzgyn/ytbi-ql/usunncxtsgw                |   8 ++-",
                " 3 files changed, 157 insertions(+), 37 deletions(-)",
            ],
        },
    ),
    # a binary row widening the count column and claiming graph room
    "binary": (
        [
            DiffStat(
                "ffqhaygr-rh/ql-sloi/rtxamz-_xqz/qyr/nbp-/srgqnp/lnlarrt",
                9999,
                10000,
                False,
                0,
                0,
            ),
            DiffStat(
                "zycidpyopumzgd/a_mntyya/oixzhsdkaaau/amvgnxaqh/oprhlhvhy"
                "ojan/rudfux-jdxkxwq/q_vgjjs/-qms-bph/zmnvflrwyvxl/ov/dyf"
                "q_mlpx/p",
                0,
                0,
                True,
                4859,
                4736,
            ),
        ],
        {
            80: [
                " .../ql-sloi/rtxamz-_xqz/qyr/nbp-/srgqnp/lnlarrt    |"
                " 19999 +++++++++----------",
                " .../q_vgjjs/-qms-bph/zmnvflrwyvxl/ov/dyfq_mlpx/p   |  "
                " Bin 4859 -> 4736 bytes",
                " 2 files changed, 9999 insertions(+), 10000 deletions(-)",
            ],
            40: [
                " .../nbp-/srgqnp/lnlarrt | 19999 +++---",
                " .../ov/dyfq_mlpx/p      |   Bin 4859 -> 4736 bytes",
                " 2 files changed, 9999 insertions(+), 10000 deletions(-)",
            ],
        },
    ),
    # a long name with a small change, at and under the narrowest table
    "small": (
        [
            DiffStat(
                "abcdefghij/klmnopqrst/uvwxyzabcd/efghijklmn/opqrstuvwx",
                3,
                0,
                False,
                0,
                0,
            ),
        ],
        {
            26: [
                " ...opqrstuvwx | 3 +++",
                " 1 file changed, 3 insertions(+)",
            ],
            27: [
                " .../opqrstuvwx    | 3 +++",
                " 1 file changed, 3 insertions(+)",
            ],
            20: [
                " ...rstuvwx | 3 +++",
                " 1 file changed, 3 insertions(+)",
            ],
        },
    ),
    # wide characters cut by bytes and padded by columns, renames cut like any path
    "wide": (
        [
            DiffStat(
                "abc/中文名字/x.txt",
                2,
                0,
                False,
                0,
                0,
            ),
            DiffStat(
                "keep/same/dir/{oldname.txt => newname.txt}",
                0,
                0,
                False,
                0,
                0,
            ),
            DiffStat(
                "nodirectorybutaverylongfilenamewithoutanyslashesatallrea"
                "llylong.txt",
                11,
                0,
                False,
                0,
                0,
            ),
            DiffStat(
                "plain/without/any/wide/characters/at/all/in/this/path/na"
                "me.txt",
                0,
                6,
                False,
                0,
                0,
            ),
            DiffStat(
                "ren/{old/place => new/spot}/file.txt",
                0,
                0,
                False,
                0,
                0,
            ),
            DiffStat(
                "目录/子目录/非常长的文件名字在这里/文件一.txt",
                10,
                0,
                False,
                0,
                0,
            ),
        ],
        {
            40: [
                " abc/中文名字/x.txt        |  2 ++",
                " ...me.txt => newname.txt} |  0",
                " ...hesatallreallylong.txt | 11 +++++++",
                " .../in/this/path/name.txt |  6 ----",
                " .../spot}/file.txt        |  0",
                " .../文件一.txt            | 10 ++++++",
                " 6 files changed, 23 insertions(+), 6 deletions(-)",
            ],
            50: [
                " abc/中文名字/x.txt               |  2 ++",
                " .../{oldname.txt => newname.txt} |  0",
                " ...anyslashesatallreallylong.txt | 11 ++++++++++",
                " .../at/all/in/this/path/name.txt |  6 -----",
                " .../place => new/spot}/file.txt  |  0",
                " .../非常长的文件名字在这里/文件一.txt | 10 +++++++++",
                " 6 files changed, 23 insertions(+), 6 deletions(-)",
            ],
        },
    ),
}


@pytest.mark.parametrize(
    "probe,width",
    [
        (probe, width)
        for probe, (_, rows) in STAT_PROBES.items()
        for width in rows
    ],
)
def test_stat_table_lays_out_as_git_measures(probe, width):
    stats, rows = STAT_PROBES[probe]
    assert stat_table(stats, width) == rows[width]


def test_stat_table_of_nothing_is_empty():
    assert stat_table([]) == []


def test_stat_table_gives_an_unchanged_binary_no_sizes():
    store, ids = store_with(b"\0one", b"\0two!")
    before = {b"kept": (MODE, ids[0]), b"new": (MODE, ids[0])}
    after = {b"kept": (EXECUTABLE, ids[0]), b"new": (MODE, ids[1])}
    assert stat_table(diffstat(store, before, after)) == [
        " kept | Bin",
        " new  | Bin 4 -> 5 bytes",
        " 2 files changed, 0 insertions(+), 0 deletions(-)",
    ]
