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
import io
import json
import struct
from importlib.resources import files
from pathlib import Path

import pytest

from mirage.machine.constants import (
    SYNC_ADMISSION,
    SYNC_HOME,
    SYNC_PART_BYTES,
    SYNC_TRANSFERS,
)
from tests.fixtures.sync_guest import (
    CODEC,
    CORPUS,
    GUEST,
    INCARNATION,
    Helper,
)
from tests.fixtures.sync_guest import (
    helper as helper,
)


@pytest.mark.parametrize(
    "case",
    json.loads((CORPUS / "cases.json").read_bytes()),
    ids=lambda case: case["name"],
)
def test_archive_corpus(case: dict, tmp_path: Path) -> None:
    packed = (CORPUS / f"{case['name']}.msync").read_bytes()
    if "reason" in case:
        with pytest.raises(CODEC["Failure"]) as error:
            CODEC["decode"](io.BytesIO(packed), tmp_path)
        assert error.value.error["reason"] == case["reason"]
        return
    control, entries, end = CODEC["decode"](io.BytesIO(packed), tmp_path)
    assert control == case["control"]
    assert entries == [item["header"] for item in case["entries"]]
    assert end == case["end"]
    for index, item in enumerate(case["entries"]):
        if item["body_sha256"] is not None:
            assert (
                hashlib.sha256(
                    (tmp_path / str(index)).read_bytes()
                ).hexdigest()
                == item["body_sha256"]
            )
    result = io.BytesIO()
    assert CODEC["encode"](result, control, entries, tmp_path) == end
    assert result.getvalue() == packed


def test_packaged_helper_and_real_probe(helper: Helper) -> None:
    source = files("mirage.machine.sync").joinpath("guest.py.txt").read_bytes()
    assert source == GUEST.read_bytes()
    assert "\r" not in source.decode("utf-8")
    probe = helper.call("probe")
    assert probe["sha256"] == hashlib.sha256(source).hexdigest()
    assert probe["version"] == 1
    assert probe["cgroup"] == {
        "v2": True,
        "home": str(helper.cgroup),
        "writable": True,
        "freezer": False,
        "reason": "empty-child freezer test failed",
    }
    assert probe["admission"] == {"state": "closed", "generation": 1}
    assert probe["roots"] == []
    assert SYNC_HOME == ".mirage/sync"
    assert (helper.home / SYNC_ADMISSION).read_bytes() == b"closed 1\n"
    assert (
        CODEC["SYNC_ADMISSION"],
        CODEC["SYNC_TRANSFERS"],
        CODEC["SYNC_PART_BYTES"],
    ) == (
        SYNC_ADMISSION,
        SYNC_TRANSFERS,
        SYNC_PART_BYTES,
    )


def test_archive_aggregate_header_limit(tmp_path: Path) -> None:
    def frame(header: dict) -> bytes:
        raw = json.dumps(header).encode()
        return struct.pack(">I", len(raw)) + raw

    first = CODEC["control"]("apply", "main", INCARNATION, base=1, target=2)
    packed = io.BytesIO(
        b"MSYNC1\n"
        + frame(first)
        + b"".join(
            frame(
                dict(type="symlink", path=f"{index:03d}", target="x" * 65_000)
            )
            for index in range(130)
        )
    )
    with pytest.raises(CODEC["Failure"]) as error:
        CODEC["decode"](packed, tmp_path)
    assert error.value.error["reason"] == "limit"
