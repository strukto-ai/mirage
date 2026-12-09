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

from mirage.rs.namespace import Checked, Namespace, StatAnswer
from mirage.utils.stat_view import ident


def test_lone_surrogates_and_astral_characters_come_back_as_they_went_in():
    # Text crosses as UTF-8 with a lone surrogate written as its own three
    # bytes, so a path is never folded into another (U+FFFD included).
    table = Namespace()
    link = "/d/\ud800-\udcff-😀"
    target = "/t/\udbff-é"
    table.symlink(link, target, 4.0)
    assert table.symlink_targets() == [(link, target)]
    assert table.meta_for(link) == (
        target,
        4.0,
        None,
        None,
        None,
        None,
        None,
        [],
    )
    rows = table.meta_for_each([link, "/none", link])
    assert [row and row[0] for row in rows] == [target, None, target]
    assert table.meta_for("/d/\N{REPLACEMENT CHARACTER}-\udcff-😀") is None
    pair = "\U0000d83d\U0000de00"
    assert table.meta_for("/d/\ud800-\udcff-" + pair) is None
    assert list(table) == [link]


def test_every_field_a_stat_reads_comes_back_and_xattrs_stay_behind():
    # A stat never shows an extended attribute, so a node read leaves its
    # values in the table, where xattrs reads them.
    table = Namespace()
    table.set_attrs("/f", 0o600, "root", 7, "2026-12-07", 3.0)
    row = table.set_xattr("/f", "user.k", b"\x01")
    assert row[7] == [("user.k", b"\x01")]
    assert table.meta_for("/f") == (
        None,
        3.0,
        0o600,
        "root",
        7,
        "2026-12-07",
        None,
        [],
    )
    assert table.xattrs("/f") == [("user.k", b"\x01")]
    table.clear_times("/g", 5.0, False)
    assert table.meta_for("/g") == (
        None,
        None,
        None,
        None,
        None,
        None,
        5.0,
        [],
    )
    rows = table.meta_for_each(["/g", "/f", "/h"])
    assert [row and row[3] for row in rows] == [None, "root", None]
    assert table.meta_for("/h") is None


def test_an_owner_id_past_what_the_table_holds_is_refused():
    table = Namespace()
    with pytest.raises(OverflowError):
        table.set_attrs("/f", None, 2**63, None, None, None)
    assert table.meta_for("/f") is None


def test_a_walk_names_what_the_host_does_in_order():
    # One crossing per op: the walk asks for the probes its dots need, then
    # hands back each argument as walked and followed, the gate's questions
    # and any refusal, the follow of other path arguments left for later
    # where one needs a probe.
    table = Namespace()
    table.symlink("/d/l", "/real", 1.0)
    dotted = ("/f", "x/../f", "/x/../f", False)
    assert table.walk(0, dotted, None, [], False, None, []) == [(0, "/x", 0)]
    answered = [("/x", True, True)]
    assert table.walk(0, dotted, None, [], False, None, answered) == [
        (7,),
        (1, [(0, -1), (1, -1), (2, -1)]),
        (10,),
    ]
    linked = ("/d/l/f", "/d/l/f", None, False)
    assert table.walk(0, linked, None, [], False, None, [])[0] == (
        3,
        -1,
        "/real/f",
    )
    hides = b'{"visibility": {"hidden": {"paths": [[47,115]]}}}'
    hidden = ("/s/x", "/s/x", None, False)
    assert table.walk(0, hidden, None, [], False, hides, []) == [
        (2, 0, (3, "/s/x"))
    ]
    plain = ("/f", "/f", None, False)
    events = table.walk(0, plain, None, [dotted], False, None, [])
    assert events[-2:] == [(10,), (8,)]
    later = table.follow_later(0, plain, None, [dotted], None, None, [])
    assert later == [(10,), (0, "/x", 0)]
    later = table.follow_later(0, plain, None, [dotted], None, None, answered)
    assert later[-1] == (1, [(0, 0), (1, 0), (2, 0)])
    moved = [("/y", True, True)]
    later = table.follow_later(0, plain, None, [dotted], None, None, moved)
    assert later[-1] == (0, "/x", 0)


# A session that hides /other and /top/secret: hiding is how a role puts a
# mount out of reach, so only a hide keeps a name out of the namespace.
SCOPED = (
    b'{"visibility": {"hidden": {"paths": '
    b"[[47,111,116,104,101,114],[47,116,111,112,47,115,101,99,114,101,116]]}}}"
)
PREFIXES = ["/base/", "/base/inner/", "/base/inner/deep/", "/other/", "/"]


def _mounted(prefixes: list[str]) -> Namespace:
    table = Namespace()
    table.set_mounts(prefixes)
    return table


def test_a_path_is_on_the_device_of_its_longest_visible_mount():
    # The device is a mount's, so a walk tells a boundary by it; a path no
    # mount serves is on the namespace's own, a root mount's.
    table = _mounted(["/base/inner/", "/base/"])
    assert table.device("/base/inner/f", []) == ident("/base/inner/")
    assert table.device("/base/f", []) == ident("/base/")
    assert table.device("/base/inner/f", [0]) == ident("/base/")
    assert table.device("/etc", []) == ident("/")


def test_structure_stats_as_a_directory_that_agrees_with_the_listing():
    # ln permits a link below a chain no backend serves; every ancestor of
    # the link stats as a directory, or the link is reachable by its path
    # yet invisible to a walk from above. The link itself is no structure:
    # its stat is the lstat surface's.
    linked = Namespace()
    linked.symlink("/ghost/deep/lnk", "/base", 1.0)
    assert linked.namespace_stat("/ghost", None, []) == ("ghost", 3)
    assert linked.namespace_stat("/ghost/deep/lnk", None, []) is None
    table = _mounted(PREFIXES)
    assert table.namespace_stat("/base", None, []) == ("base", 3)
    assert table.namespace_stat("/", None, []) == ("/", 4)
    assert table.namespace_stat("/base/ghost", None, []) is None


def test_structure_hides_a_hidden_mount():
    # /top exists only because a hidden mount sits below it: the namespace
    # must deny knowing anything there, or /top hands back the name below.
    table = _mounted(["/top/secret/", *PREFIXES])
    assert table.namespace_stat("/top", SCOPED, []) is None
    assert table.namespace_stat("/top", None, []) == ("top", 3)
    assert table.namespace_stat("/", SCOPED, []) == ("/", 3)


def test_a_directory_counts_the_folders_its_store_holds_no_directory_at():
    # A mount point is a folder of the directory it sits in, and so is a
    # folder above a deeper link; a link of its own is no folder. Each one
    # the store holds nothing (or no directory) at adds a link; one the
    # store cannot be asked about is left to the store's count.
    table = _mounted(PREFIXES)
    table.symlink("/base/lnk", "/other", 1.0)
    table.symlink("/base/up/deep/l", "/other", 1.0)
    held = (True, False, True, 2)
    assert table.stat_answer("/base", None, [], held, []) == (
        StatAnswer.CHECK,
        ["inner", "up"],
    )
    checked = [Checked.DIRECTORY, Checked.MISSING]
    tag, fields = table.stat_answer("/base", None, [], held, checked)
    assert (tag, fields) == (
        StatAnswer.ROW,
        {"dev": ident("/base/"), "nlink": 3},
    )
    unknown = (True, False, True, None)
    assert table.stat_answer("/base", None, [], unknown, [])[0] == (
        StatAnswer.ROW
    )
    assert table.stat_answer("/base/ghost", None, [], None, []) == (
        StatAnswer.MISSING,
        None,
    )


def test_a_mount_root_is_named_as_it_is_mounted():
    # A mount's root answers as its backend's own root, "/".
    table = _mounted(PREFIXES)
    root = (True, True, True, None)
    _, fields = table.stat_answer("/base/inner/", None, [], root, [])
    assert fields == {"dev": ident("/base/inner/"), "name": "inner"}
    _, fields = table.stat_answer("/", None, [], root, [])
    assert fields == {"dev": ident("/")}


def test_the_overlay_wins_per_field_and_an_observed_time_fills_a_gap():
    # A backend with no slot for an attribute keeps it in the node table;
    # the time mirage last wrote a file shows only where its backend keeps
    # none, and a time set on purpose beats it.
    table = _mounted(["/"])
    table.set_attrs("/f", 0o640, 7, 8, None, None)
    file = (False, False, True, 1)
    _, fields = table.stat_answer("/f", None, [], file, [])
    assert fields == {"dev": ident("/"), "mode": 0o640, "uid": 7, "gid": 8}
    table.clear_times("/o", 1767312000.0, False)
    assert "modified" not in table.stat_answer("/o", None, [], file, [])[1]
    bare = (False, False, False, 1)
    _, fields = table.stat_answer("/o", None, [], bare, [])
    assert fields["modified"] == 1767312000.0
    table.set_attrs("/o", None, None, None, None, 1767398400.0)
    _, fields = table.stat_answer("/o", None, [], bare, [])
    assert fields["modified"] == 1767398400.0
    table.symlink("/l", "/f", 1767312000.0)
    _, fields = table.stat_answer("/l", None, [], bare, [])
    assert "modified" not in fields


def test_a_tree_read_gains_a_link_per_deeper_mount_point_and_each_overlay():
    # A subtree read meets a mount point a directory in it holds where the
    # read holds nothing, as a stat of that directory counts one.
    table = _mounted(["/base/", "/base/a/m/"])
    table.set_attrs("/base/a/f", 0o600, None, None, None, None)
    entries = [("a", True, 2), ("a/f", True, 1), ("b", True, None)]
    dev = ident("/base/")
    assert table.tree_answer("/base", None, [], entries) == [
        {"dev": dev, "nlink": 3},
        {"dev": dev, "mode": 0o600},
        {"dev": dev},
    ]
