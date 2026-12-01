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

from mirage.cache.staged.utils import held_stat, rewritten, rewritten_size
from mirage.types import FileStat, FileType, PathSpec


@pytest.mark.parametrize(
    ("name", "current", "data", "at", "expected"),
    [
        ("append", b"ab", b"cd", 0, b"abcd"),
        ("pwrite", b"abcdef", b"XY", 2, b"abXYef"),
        ("pwrite", b"ab", b"Z", 4, b"ab\0\0Z"),
        ("pwrite", b"abc", b"XYZW", 1, b"aXYZW"),
        ("pwrite", b"x", b"", 4, b"x"),
        ("truncate", b"abcdef", b"", 2, b"ab"),
        ("truncate", b"ab", b"", 4, b"ab\0\0"),
        ("create", b"kept", b"", 0, b"kept"),
    ],
)
def test_rewritten_leaves_what_the_syscall_would(
    name: str, current: bytes, data: bytes, at: int, expected: bytes
) -> None:
    assert rewritten(name, current, data, at) == expected


def test_a_held_new_file_stats_as_a_file_of_its_held_size():
    row = held_stat(PathSpec.from_str_path("/d/new.txt"), 3, None, "T")
    assert (row.name, row.size, row.type, row.modified) == (
        "new.txt",
        3,
        FileType.FILE,
        "T",
    )


def test_a_held_file_keeps_the_store_row_but_no_version_of_it():
    # The held bytes are no version the store has, so a token on the
    # row would let a reader take them for one.
    stored = FileStat(
        name="a",
        size=10,
        modified="old",
        fingerprint="etag",
        revision="r1",
        type=FileType.FILE,
        mode=0o600,
    )
    row = held_stat(PathSpec.from_str_path("/d/a"), 4, stored, "now")
    assert (row.size, row.modified, row.mode) == (4, "now", 0o600)
    assert (row.fingerprint, row.revision) == (None, None)


@pytest.mark.parametrize(
    ("name", "current", "data", "at", "expected"),
    [
        ("append", 2, 2, 0, 4),
        ("pwrite", 6, 2, 2, 6),
        ("pwrite", 2, 1, 4, 5),
        ("pwrite", 1, 0, 4, 1),
        ("truncate", 6, 0, 2, 2),
        ("truncate", 0, 0, 1 << 40, 1 << 40),
        ("create", 4, 0, 0, 4),
    ],
)
def test_rewritten_size_is_the_length_rewritten_leaves(
    name: str, current: int, data: int, at: int, expected: int
) -> None:
    assert rewritten_size(name, current, data, at) == expected
