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

import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from tests.conftest import (
    _FileDurations,
    _read_file_durations,
    _shard_of_each_file,
)


def _write_test_file(path: Path, count: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    body = "".join(f"def test_{i}():\n    pass\n" for i in range(count))
    path.write_text(body, encoding="utf-8")


def test_read_file_durations_handles_missing_and_malformed_inputs(tmp_path):
    assert _read_file_durations(None) == {}
    assert _read_file_durations(tmp_path / "absent.json") == {}

    broken = tmp_path / "broken.json"
    broken.write_text("{not json", encoding="utf-8")
    assert _read_file_durations(broken) == {}

    non_dict = tmp_path / "list.json"
    non_dict.write_text("[1, 2, 3]", encoding="utf-8")
    assert _read_file_durations(non_dict) == {}

    mixed = tmp_path / "mixed.json"
    mixed.write_text(
        json.dumps(
            {
                "a/test_ok.py": 2,
                "a/test_float.py": 1.5,
                "a/test_zero.py": 0,
                "a/test_neg.py": -1.0,
                "a/test_bool.py": True,
                "a/test_str.py": "3.0",
            }
        ),
        encoding="utf-8",
    )
    assert _read_file_durations(mixed) == {
        "a/test_ok.py": 2.0,
        "a/test_float.py": 1.5,
    }


def test_read_file_durations_filters_non_finite_numbers(tmp_path):
    non_finite = tmp_path / "non_finite.json"
    non_finite.write_text(
        '{"a/test_ok.py": 1.25, "a/test_nan.py": NaN, "a/test_inf.py": Infinity}',
        encoding="utf-8",
    )
    assert _read_file_durations(non_finite) == {"a/test_ok.py": 1.25}


def test_shard_of_each_file_balances_counts_without_history(tmp_path):
    files = {
        tmp_path / "test_a.py": 4,
        tmp_path / "test_b.py": 4,
        tmp_path / "test_c.py": 2,
        tmp_path / "test_d.py": 2,
        tmp_path / "helper.py": 9,
    }
    for path, count in files.items():
        _write_test_file(path, count)

    assignment = _shard_of_each_file(tmp_path, 2, {})
    assert tmp_path / "helper.py" not in assignment
    assert set(assignment) == {
        tmp_path / "test_a.py",
        tmp_path / "test_b.py",
        tmp_path / "test_c.py",
        tmp_path / "test_d.py",
    }
    assert set(assignment.values()) == {0, 1}
    totals = [0, 0]
    for path, shard in assignment.items():
        totals[shard] += files[path]
    assert totals == [6, 6]


def test_shard_of_each_file_uses_durations_and_estimates_new_files(tmp_path):
    a = tmp_path / "test_a.py"
    b = tmp_path / "test_b.py"
    c = tmp_path / "test_c.py"
    d = tmp_path / "test_d.py"
    _write_test_file(a, 1)
    _write_test_file(b, 1)
    _write_test_file(c, 1)
    _write_test_file(d, 3)

    # Measured median seconds/test is median([10.0, 4.0, 2.0]) = 4.0,
    # so unmeasured test_d.py (3 tests) estimates to 12.0s.
    # Sorted descending: d (12), a (10), b (4), c (2)
    # -> shard 0: d (12) + c (2) = 14; shard 1: a (10) + b (4) = 14.
    assignment = _shard_of_each_file(
        tmp_path,
        2,
        {"test_a.py": 10.0, "test_b.py": 4.0, "test_c.py": 2.0},
    )
    assert assignment[d] != assignment[a]
    assert assignment[b] == assignment[a]
    assert assignment[c] == assignment[d]


def test_shard_of_each_file_breaks_equal_weights_deterministically(tmp_path):
    paths = [tmp_path / f"test_{i}.py" for i in range(4)]
    for path in paths:
        _write_test_file(path, 2)
    first = _shard_of_each_file(tmp_path, 2, {})
    second = _shard_of_each_file(tmp_path, 2, {})
    assert first == second
    assert list(first.values()) == [0, 1, 0, 1]


def test_file_durations_records_phases_skipped_files_and_exit_status(tmp_path):
    output = tmp_path / "out" / "durations.json"
    plugin = _FileDurations(Path(__file__).parent.parent, output)

    plugin.pytest_collectreport(
        SimpleNamespace(skipped=True, nodeid="tests/test_skipped.py")
    )
    plugin.pytest_collectreport(
        SimpleNamespace(skipped=False, nodeid="tests/test_not_skipped.py")
    )
    plugin.pytest_runtest_logreport(
        SimpleNamespace(nodeid="tests/pkg/test_x.py::test_one", duration=0.25)
    )
    plugin.pytest_runtest_logreport(
        SimpleNamespace(nodeid="tests/pkg/test_x.py::test_one", duration=0.75)
    )
    plugin.pytest_runtest_logreport(
        SimpleNamespace(nodeid="other/test_outside.py::test_one", duration=9.0)
    )

    plugin.pytest_sessionfinish(pytest.ExitCode.TESTS_FAILED)
    assert not output.exists()

    plugin.pytest_sessionfinish(pytest.ExitCode.OK)
    assert json.loads(output.read_text(encoding="utf-8")) == {
        "pkg/test_x.py": 1.0,
        "test_skipped.py": 0.0,
    }
