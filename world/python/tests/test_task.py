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

import pytest
from simworld import Task


def test_a_string_is_a_worlds_folder_and_a_mapping_its_reset() -> None:
    task = Task(
        {
            "slack": "worlds/slack",
            "linear": {
                "world": {"issues": []},
                "epoch": "2026-01-05T09:00:00Z",
            },
        },
        "incident",
    )
    assert task.name == "incident"
    assert task.worlds == {
        "slack": {"world": "worlds/slack"},
        "linear": {"world": {"issues": []}, "epoch": "2026-01-05T09:00:00Z"},
    }


def test_a_task_with_no_name_takes_a_fresh_one() -> None:
    names = {Task({}).name for _ in range(3)}
    assert len(names) == 3


def test_an_entry_a_reset_does_not_take_is_refused() -> None:
    with pytest.raises(ValueError, match="not rows"):
        Task({"slack": {"rows": []}})


def test_a_task_files_folders_are_found_from_its_own_folder(
    tmp_path: Path,
) -> None:
    worlds = {
        "slack": "worlds/slack",
        "github": {"world": "worlds/github", "tenants": ["integ"]},
        "linear": {"world": {"issues": []}},
        "notion": "/elsewhere/notion",
    }
    path = tmp_path / "task.json"
    path.write_text(json.dumps({"name": "seven", "worlds": worlds}))
    task = Task.read(path)
    assert task.name == "seven"
    assert task.worlds == {
        "slack": {"world": str(tmp_path / "worlds" / "slack")},
        "github": {
            "world": str(tmp_path / "worlds" / "github"),
            "tenants": ["integ"],
        },
        "linear": {"world": {"issues": []}},
        "notion": {"world": "/elsewhere/notion"},
    }


def test_a_task_file_states_name_and_worlds_only(tmp_path: Path) -> None:
    path = tmp_path / "task.json"
    path.write_text(json.dumps({"worlds": {}, "turns": 8}))
    with pytest.raises(ValueError, match="not turns"):
        Task.read(path)
