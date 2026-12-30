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

from dataclasses import replace
from datetime import UTC, datetime, timedelta

import pytest

from mirage.commands.builtin.utils import formatting
from mirage.commands.builtin.utils.identity import Identity
from mirage.commands.builtin.utils.types import BlockSize
from mirage.types import (
    DEVICE_NUMBERS_KEY,
    ContentType,
    FileStat,
    FileType,
    LsTimeKind,
)
from mirage.utils.clock import ManualClock, run_with_system_clock
from mirage.utils.timezone import resolve_tz


def test_find_ls_and_ls_show_the_year_for_an_old_or_future_time():
    # GNU: a time older than the recent window, or in the future, shows
    # `Mon DD  YYYY` in place of `HH:MM`. findutils' window is 180 days
    # back and an hour ahead; ls's is half a year back and never ahead.
    old = FileStat(
        name="old", size=1, modified="2020-01-02T03:04:00Z", type=FileType.FILE
    )
    assert formatting.format_find_ls(old, None).endswith(
        "        1 Jan  2  2020 old"
    )
    assert formatting.format_ls_long([old])[0].endswith(" 1 Jan  2  2020 old")
    far = FileStat(
        name="far", size=1, modified="2999-09-06T04:49:00Z", type=FileType.FILE
    )
    assert formatting.format_find_ls(far, None).endswith(" Sep  6  2999 far")
    assert formatting.format_ls_long([far])[0].endswith(" Sep  6  2999 far")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("ahead", "column"), [(0, "Jan  2 03:04"), (1, "Jan  2  2030")]
)
async def test_ls_shows_the_time_of_a_file_made_as_the_clock_reads(
    ahead, column
):
    # A millisecond clock can read the same for the file and the listing.
    made = FileStat(
        name="f", modified="2030-01-02T03:04:00Z", type=FileType.FILE
    )

    async def listed() -> list[str]:
        return formatting.format_ls_long([made])

    now = datetime(2030, 1, 2, 3, 4, tzinfo=UTC).timestamp() - ahead
    lines = await run_with_system_clock(ManualClock(now), listed())
    assert lines[0].endswith(f" {column} f")


def test_ls_and_find_ls_read_the_time_in_the_zone_tz_names():
    # GNU: `TZ=Asia/Shanghai ls -l` and `find -ls` print the wall clock
    # of the zone `TZ` names, the date included; unset is UTC here.
    old = FileStat(
        name="old", size=1, modified="2020-01-02T20:04:00Z", type=FileType.FILE
    )
    shanghai = resolve_tz("Asia/Shanghai")
    columns = replace(formatting.DEFAULT_COLUMNS, zone=shanghai)
    assert formatting.format_ls_long([old], columns=columns)[0].endswith(
        " 1 Jan  3  2020 old"
    )
    assert formatting.format_find_ls(old, None, shanghai).endswith(
        " Jan  3  2020 old"
    )
    assert formatting.format_ls_long([old])[0].endswith(" 1 Jan  2  2020 old")
    assert formatting.styled_time(old.modified, "+%F %H %z", shanghai) == (
        "2020-01-03 04 +0800"
    )
    assert formatting.styled_time(old.modified, "full-iso", shanghai) == (
        "2020-01-03 04:04:00.000000000 +0800"
    )


def test_scaled_size_rounds_up_like_gnu():
    # `ls -l --block-size=K` on 6 bytes prints 1K; =4 on 10 bytes prints 3.
    assert formatting.scaled_size(6, BlockSize(1024, "K"), False) == "1K"
    assert formatting.scaled_size(10, BlockSize(4, ""), False) == "3"
    assert formatting.scaled_size(10, BlockSize(1000, "kB"), False) == "1kB"
    assert (
        formatting.scaled_size(1500, BlockSize(1000, "", 1000), False)
        == "1.5k"
    )
    assert (
        formatting.scaled_size(1500, BlockSize(1024, "", 1024), False)
        == "1.5K"
    )
    assert formatting.scaled_size(1500, None, True) == "1.5K"
    assert formatting.scaled_size(1500, None, False) == "1500"


@pytest.mark.parametrize(
    "size,modified,expected",
    [
        (None, "2020-01-02T03:04:00Z", "- Jan  2  2020"),
        (0, None, "0 -"),
        (None, None, "- -"),
    ],
)
def test_size_and_time_are_independently_unknown(size, modified, expected):
    row = FileStat(
        name="file", type=FileType.FILE, size=size, modified=modified
    )
    assert (
        formatting.format_ls_long([row])[0]
        == f"-rw-r--r-- 1 root root {expected} file"
    )


def test_a_fifo_row_is_prw_with_size_zero():
    row = FileStat(name="63", type=FileType.FIFO)
    assert formatting.ls_mode_string(row) == "prw-------"
    line = formatting.format_ls_long([row])[0]
    assert line.startswith("prw------- ")
    assert line.endswith(" 0 - 63")


def test_full_iso_time_keeps_the_stamp_digits_in_the_zone():
    stamp = "2026-03-04T05:06:07.123456789Z"
    assert formatting.full_iso_time(stamp) == (
        "2026-03-04 05:06:07.123456789 +0000"
    )
    assert formatting.full_iso_time(stamp, resolve_tz("Asia/Hong_Kong")) == (
        "2026-03-04 13:06:07.123456789 +0800"
    )
    assert formatting.full_iso_time(None, resolve_tz("UTC-8")) == (
        "1970-01-01 08:00:00.000000000 +0800"
    )


@pytest.mark.parametrize(
    "stamp,shown",
    [
        ("9999-12-31T23:59:59.999999", "9999-12-31 23:59:59.999999000 +0000"),
        ("2026-03-04T05:06:07.999999", "2026-03-04 05:06:07.999999000 +0000"),
    ],
)
def test_full_iso_time_never_rounds_into_the_next_second(stamp, shown):
    assert formatting.full_iso_time(stamp) == shown
    assert formatting.styled_time(stamp, "full-iso") == shown
    assert formatting.styled_time(stamp, "+%F %T") == shown[:19]


def test_a_moment_a_zone_carries_past_year_9999_keeps_its_own_clock():
    zone = resolve_tz("Asia/Hong_Kong")
    stamp = "9999-12-31T23:59:59Z"
    shown = "9999-12-31 23:59:59.000000000 +0000"
    assert formatting.full_iso_time(stamp, zone) == shown
    assert formatting.context_time(stamp, zone) == "Fri Dec 31 23:59:59 9999"
    assert formatting.styled_time(stamp, "long-iso", zone) == (
        "9999-12-31 23:59"
    )
    assert formatting.styled_time(stamp, "locale", zone) == "Dec 31  9999"


# Read off GNU coreutils 9.7 (`ls -lh` on a file of each size, debian
# stable-slim). The three rows that matter are the ones a plain
# divide-and-format gets wrong: no suffix under 1024, rounding *up* to
# the shown precision (1025 -> 1.1K), and the decimal dropping once the
# value reaches ten (10240 -> 10K). 1048575 pins the carry: it ceils to
# 1024K, which GNU re-scales to 1.0M.
GNU_HUMAN_SIZES = [
    (0, "0"),
    (1, "1"),
    (24, "24"),
    (500, "500"),
    (999, "999"),
    (1000, "1000"),
    (1023, "1023"),
    (1024, "1.0K"),
    (1025, "1.1K"),
    (1126, "1.1K"),
    (1127, "1.2K"),
    (1536, "1.5K"),
    (2048, "2.0K"),
    (10188, "10K"),
    (10240, "10K"),
    (10241, "11K"),
    (11263, "11K"),
    (1048575, "1.0M"),
    (1048576, "1.0M"),
    (1024 * 1024 + 512 * 1024, "1.5M"),
    (1073741824, "1.0G"),
    # Past 2**53/10, so a `n * 10` intermediate stops being exact.
    # GNU says 1.8P; a float product rounds down and yields 1.7P.
    (1914029841632461, "1.8P"),
]


@pytest.mark.parametrize(("size", "expected"), GNU_HUMAN_SIZES)
def test_human_size_matches_gnu(size: int, expected: str):
    assert formatting.human_size(size) == expected


def test_format_ls_long_regular_file():
    stat = FileStat(
        name="file.txt",
        size=5,
        type=FileType.FILE,
        content=ContentType.TEXT,
        modified="2026-01-01T00:00:00Z",
    )
    [line] = formatting.format_ls_long([stat])
    assert line == "-rw-r--r-- 1 root root 5 Jan  1  2026 file.txt"


def test_format_ls_long_owner_and_group_are_the_profile():
    stat = FileStat(
        name="file.txt",
        size=5,
        type=FileType.FILE,
        modified="2026-01-01T00:00:00Z",
    )
    identity = Identity(profile="admin")
    [line] = formatting.format_ls_long([stat], identity=identity)
    assert line == "-rw-r--r-- 1 admin admin 5 Jan  1  2026 file.txt"
    # A reported uid/gid (disk, or a chown in the overlay) wins over both.
    owned = replace(stat, uid=501, gid="staff")
    [line] = formatting.format_ls_long([owned], identity=identity)
    assert line == "-rw-r--r-- 1 501 staff 5 Jan  1  2026 file.txt"


def test_format_ls_long_aligns_a_number_right_and_a_name_left():
    stat = FileStat(
        name="f", size=0, type=FileType.FILE, modified="2026-01-01T00:00:00Z"
    )
    rows = [replace(stat, uid=77, gid=77), replace(stat, uid=0, gid=0)]
    long = [line[:22] for line in formatting.format_ls_long(rows)]
    assert long == ["-rw-r--r-- 1   77   77", "-rw-r--r-- 1 root root"]
    numeric = formatting.format_ls_long(
        rows, columns=replace(formatting.DEFAULT_COLUMNS, numeric=True)
    )
    assert [line[:18] for line in numeric] == [
        "-rw-r--r-- 1 77 77",
        "-rw-r--r-- 1  0  0",
    ]


def test_format_ls_long_metadata_less_row_keeps_the_owner_columns():
    # A synthetic directory with neither size nor mtime shows DIR_SIZE
    # and `-` for the time rather than inventing the epoch, and still
    # names who the session is; a file with neither shows `-` for both.
    stat = FileStat(name="dev", type=FileType.DIRECTORY)
    [line] = formatting.format_ls_long([stat])
    assert line == "drwxr-xr-x 1 root root 4096 - dev"
    [line] = formatting.format_ls_long(
        [stat], identity=Identity(profile="admin")
    )
    assert line == "drwxr-xr-x 1 admin admin 4096 - dev"
    [line] = formatting.format_ls_long([stat], human=True)
    assert line == "drwxr-xr-x 1 root root 4.0K - dev"
    [line] = formatting.format_ls_long(
        [FileStat(name="page", type=FileType.FILE)]
    )
    assert line == "-rw-r--r-- 1 root root - - page"


def test_format_ls_long_device_row():
    null = FileStat(
        name="null",
        type=FileType.CHAR_DEVICE,
        extra={DEVICE_NUMBERS_KEY: (1, 3)},
    )
    [line] = formatting.format_ls_long(
        [null], identity=Identity(profile="admin")
    )
    assert line == "crw-rw-rw- 1 admin admin 1, 3 - null"


def test_format_ls_long_directory():
    stat = FileStat(
        name="sub",
        size=0,
        type=FileType.DIRECTORY,
        modified="2026-01-01T00:00:00Z",
    )
    [line] = formatting.format_ls_long([stat])
    assert line.startswith("drwxr-xr-x ")
    assert line.endswith(" sub")


def test_format_ls_long_size_alignment():
    stats = [
        FileStat(
            name="a",
            size=5,
            type=FileType.FILE,
            content=ContentType.TEXT,
            modified="2026-01-01T00:00:00Z",
        ),
        FileStat(
            name="b",
            size=1234,
            type=FileType.FILE,
            content=ContentType.TEXT,
            modified="2026-01-01T00:00:00Z",
        ),
    ]
    lines = formatting.format_ls_long(stats)
    assert "    5 Jan  1  2026 a" in lines[0]
    assert " 1234 Jan  1  2026 b" in lines[1]


def test_format_ls_long_human_size():
    stat = FileStat(
        name="big",
        size=2048,
        type=FileType.FILE,
        content=ContentType.TEXT,
        modified="2026-01-01T00:00:00Z",
    )
    [line] = formatting.format_ls_long([stat], human=True)
    assert "2.0K" in line
    assert " 2048 " not in line


def test_the_block_size_mirage_rs_answers_is_read_and_another_refused():
    # mirage-rs answers --block-size as a divisor, a suffix and a human
    # base; anything else is its bug, refused rather than guessed at.
    assert formatting.block_size_of(None) is None
    assert formatting.block_size_of(
        {"divisor": "1024", "suffix": "K", "human_base": None}
    ) == BlockSize(1024, "K", None)
    with pytest.raises(TypeError, match="read block size as '1K'"):
        formatting.block_size_of("1K")
    with pytest.raises(TypeError):
        formatting.block_size_of(
            {"divisor": 1024, "suffix": "K", "human_base": None}
        )


@pytest.mark.parametrize(
    ("block", "shown"),
    [
        (BlockSize(1000, "", 1000), "1.5k"),
        (BlockSize(1024, "", 1024), "1.5K"),
        (BlockSize(1024, "K", None), "2K"),
    ],
)
def test_a_size_scales_by_its_block_size(block, shown):
    # --block-size=si scales by 1000 with GNU's lowercase k,
    # human-readable by 1024, and a fixed size rounds each count up to
    # whole units (GNU ls 9.7).
    assert formatting.scaled_size(1500, block, False) == shown


def test_a_context_diff_time_names_the_day_and_an_unknown_one_the_epoch():
    # A context diff's header names the day, ``%a %b %e %T %Y``.
    assert (
        formatting.context_time("2001-09-09T01:46:40Z")
        == "Sun Sep  9 01:46:40 2001"
    )
    assert formatting.context_time(None) == "Thu Jan  1 00:00:00 1970"


def test_the_iso_and_format_time_styles():
    # long-iso always prints the minute; iso pads an old time's year form
    # to its recent form's width; +FORMAT holding a newline names the old
    # form first.
    old = "2001-09-09T01:46:40Z"
    assert formatting.styled_time(old, "long-iso") == "2001-09-09 01:46"
    assert formatting.styled_time(old, "iso") == "2001-09-09 "
    assert formatting.styled_time(old, "+%Y") == "2001"
    assert formatting.styled_time(old, "+%Y\n%H:%M") == "2001"
    recent = datetime.now(UTC) - timedelta(hours=1)
    assert formatting.styled_time(
        recent.isoformat(), "+%Y\n%H:%M"
    ) == recent.strftime("%H:%M")
    assert formatting.styled_time(None, "long-iso") == "1970-01-01 00:00"


def test_a_time_that_names_no_zone_reads_as_utc(new_york_clock):
    shown = formatting.styled_time("2001-09-09T01:46:40", "long-iso")
    assert shown == "2001-09-09 01:46"


def test_an_ls_column_picks_its_time():
    # A backend reports one clock: the access time falls back to it, and a
    # birth time is never known.
    row = FileStat(
        name="f", type=FileType.FILE, modified="2001-09-09T01:46:40Z"
    )
    assert [
        formatting.time_of(row, LsTimeKind.ATIME),
        formatting.time_of(row, LsTimeKind.BIRTH),
        formatting.time_of(row, LsTimeKind.MTIME),
    ] == ["2001-09-09T01:46:40Z", None, "2001-09-09T01:46:40Z"]
