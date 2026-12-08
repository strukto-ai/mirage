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

from mirage.rs.namespace import Namespace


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
