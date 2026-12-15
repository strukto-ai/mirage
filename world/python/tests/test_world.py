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

import base64
from pathlib import Path

import pytest
from simworld.world import document_of, read_world


def test_a_folders_top_jsonl_files_are_its_tables(tmp_path: Path) -> None:
    (tmp_path / "issues.jsonl").write_text('{"id": "I1"}\n\n{"id": "I2"}\n')
    (tmp_path / "data").mkdir()
    (tmp_path / "data" / "rows.jsonl").write_text('{"x": 1}\n')
    (tmp_path / "notes.txt").write_bytes(b"\x00one")
    world = read_world(tmp_path)
    assert world["tables"] == {"issues": [{"id": "I1"}, {"id": "I2"}]}
    assert world["files"] == {
        "data/rows.jsonl": base64.b64encode(b'{"x": 1}\n').decode(),
        "notes.txt": base64.b64encode(b"\x00one").decode(),
    }


def test_a_linked_folder_is_read_as_if_it_sat_there(tmp_path: Path) -> None:
    (tmp_path / "corpus").mkdir()
    (tmp_path / "corpus" / "a.txt").write_text("a")
    world = tmp_path / "world"
    world.mkdir()
    (world / "tree").symlink_to("../corpus")
    assert read_world(world)["files"] == {"tree/a.txt": "YQ=="}


def test_a_link_back_into_the_world_is_refused(tmp_path: Path) -> None:
    (tmp_path / "loop").symlink_to(".")
    with pytest.raises(ValueError, match="links back into"):
        read_world(tmp_path)


def test_a_line_that_is_not_json_names_its_file_and_line(
    tmp_path: Path,
) -> None:
    (tmp_path / "issues.jsonl").write_text('{"id": "I1"}\n{oops\n')
    with pytest.raises(ValueError, match="issues.jsonl line 2 is not JSON"):
        read_world(tmp_path)


def test_rows_are_a_world_with_no_files() -> None:
    rows = {"issues": [{"id": "I1"}]}
    assert document_of(rows) == {"tables": rows, "files": {}}
