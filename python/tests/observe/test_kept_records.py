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

from mirage.observe.constants import LINE_RECORDS
from mirage.observe.context import fresh_recorder, keep_record, line_version
from mirage.observe.record import (
    DROPPED,
    OpLog,
    OpRecord,
    Recorder,
    changes_pin,
    held_records,
)


def _op(path: str, **over) -> OpRecord:
    fields = {"op": "read", "source": "s3", "bytes": 1, **over}
    return OpRecord(path=path, timestamp=1, duration_ms=0, **fields)


def _flood(line: Recorder) -> None:
    """Plain reads, which let go of what is older than they are."""
    for i in range(LINE_RECORDS):
        keep_record(line.sink, _op(f"/flood/{i}"), line)


def test_holds_the_newest_and_every_older_one_a_snapshot_reads():
    line = fresh_recorder(OpLog())
    keep_record(line.sink, _op("/plain"), line)
    keep_record(line.sink, _op("/stamped", fingerprint="v1"), line)
    keep_record(line.sink, _op("/gone", op="unlink"), line)
    _flood(line)
    assert len(line.sink) == LINE_RECORDS + 3
    assert line.sink[0] is DROPPED
    held = held_records(line.sink)
    assert [rec for rec in held if changes_pin(rec)] == line.sink[1:3]
    assert len(held) == LINE_RECORDS + 2


def test_hands_the_log_the_bytes_of_what_it_let_go():
    log = OpLog()
    line = fresh_recorder(log)
    keep_record(line.sink, _op("/sent", bytes=7), line)
    keep_record(line.sink, _op("/cached", source="ram", bytes=5), line)
    _flood(line)
    log.add(line.sink, line.let_go)
    assert (log.network_bytes, log.cache_bytes) == (LINE_RECORDS + 7, 5)
    assert all(rec is not DROPPED for rec in log.records)


@pytest.mark.parametrize("used", [False, True])
def test_answers_a_path_it_let_go_from_the_older_version_it_holds(used):
    line = fresh_recorder(OpLog())
    keep_record(line.sink, _op("/a", fingerprint="v1"), line)
    keep_record(line.sink, _op("/a"), line)
    keep_record(line.sink, _op("/b"), line)
    if used:
        assert line_version(line.index, None, "/a") == (True, None)
    _flood(line)
    assert line_version(line.index, None, "/a") == (True, "v1")
    assert line_version(line.index, None, "/b") == (False, None)


def test_lets_nothing_go_while_a_conditional_write_is_lost():
    line = fresh_recorder(OpLog())
    keep_record(line.sink, _op("/before"), line)
    line.lost.mark("/a", "v1")
    keep_record(line.sink, _op("/a"), line)
    _flood(line)
    assert all(rec is not DROPPED for rec in line.sink)
    assert not line.lost.holds("/a")


def test_counts_once_what_a_job_lets_go_after_its_line_ended():
    log = OpLog()
    line = fresh_recorder(log)
    keep_record(line.sink, _op("/early", bytes=1000), line)
    log.add(line.sink, line.let_go)
    _flood(line)
    assert line.sink[0] is DROPPED
    assert log.network_bytes == 1000


def test_a_commands_own_list_lets_go_without_a_line():
    records: list[OpRecord] = []
    for i in range(LINE_RECORDS + 1):
        keep_record(records, _op(f"/{i}"))
    assert records[0] is DROPPED
    assert len(held_records(records)) == LINE_RECORDS
