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

from mirage.runtime.python.monty.stat import (
    is_dir_row,
    is_regular_row,
    stat_result,
)
from mirage.runtime.stat import posix_stat
from mirage.runtime.types import VFSStat

pytest.importorskip("pydantic_monty", exc_type=ModuleNotFoundError)


def test_file_row_keeps_size_mode_and_stamp() -> None:
    st = stat_result(
        VFSStat(size=5, is_dir=False, mtime_ns=1_500_000_000, mode=0o100644),
        "/data/a.txt",
        "/data",
    )
    assert st.st_size == 5
    assert st.st_mode == 0o100644
    assert st.st_mtime == 1.5
    assert st.st_nlink == 1


def test_every_number_is_the_stat_every_runtime_shares() -> None:
    row = VFSStat(
        size=4096,
        is_dir=True,
        mtime_ns=2_000_000_000,
        atime_ns=1_000_000_000,
        mode=0o40755,
        uid=7,
    )
    posix = posix_stat(row, "/data/d", "/data")
    st = stat_result(row, "/data/d", "/data")
    assert (st.st_ino, st.st_dev) == (posix.ino, posix.dev)
    assert (st.st_nlink, st.st_uid, st.st_gid) == (2, 7, 0)
    assert (st.st_size, st.st_atime, st.st_mtime) == (4096, 1.0, 2.0)


def test_unknown_stamp_stays_zero_rather_than_becoming_now() -> None:
    # 0 is the file adapter's spelling of "no stamp"; monty reads 0.0 as epoch
    # zero rather than substituting the host clock.
    assert (
        stat_result(
            VFSStat(size=0, is_dir=False, mtime_ns=0, mode=0o644), "/f", "/"
        ).st_mtime
        == 0.0
    )


def test_the_sequence_half_is_this_host_s_alone() -> None:
    # The python binding builds a real namedtuple, so a guest may
    # subscript, iterate and len the answer. The TypeScript twin sends
    # a class instance (the JS wire has no namedtuple shape), where
    # only the attributes cross; `integ/runtime/path/stat.json` pins both
    # sides of that divergence.
    st = stat_result(
        VFSStat(size=5, is_dir=False, mtime_ns=0, mode=0o644), "/f", "/"
    )
    assert len(st) == 10
    assert st[0] == st.st_mode
    assert st[6] == st.st_size


def test_explicit_type_wins_when_the_directory_hint_disagrees() -> None:
    row = VFSStat(size=5, is_dir=True, mode=0o100640, mtime_ns=0)
    assert is_regular_row(row)
    assert not is_dir_row(row)
    stat = stat_result(row, "/f", "/")
    assert (stat.st_mode, stat.st_size, stat.st_nlink) == (0o100640, 5, 1)
    assert is_regular_row(
        VFSStat(size=5, is_dir=False, mode=0o640, mtime_ns=0)
    )
