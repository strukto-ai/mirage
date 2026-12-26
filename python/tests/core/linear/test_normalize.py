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

from mirage.core.linear.normalize import (
    normalize_project,
    normalize_project_issue,
)


def test_normalize_project_with_issues():
    issue = normalize_project_issue(
        {
            "id": "i1",
            "identifier": "STR-1",
            "title": "a",
            "state": {"id": "s1", "name": "Done"},
        }
    )
    project = normalize_project(
        {
            "id": "p1",
            "name": "Q1",
            "status": {"type": "started"},
            "lead": {"id": "u1"},
        },
        team_id="t1",
        team_key="STR",
        team_name="Strukto",
        issues=[issue],
    )
    assert project["project_id"] == "p1"
    assert project["team_id"] == "t1"
    assert project["team_key"] == "STR"
    assert project["state"] == "started"
    assert project["lead_id"] == "u1"
    assert project["issue_count"] == 1
    assert project["issues"] == [
        {
            "issue_id": "i1",
            "issue_key": "STR-1",
            "title": "a",
            "state_id": "s1",
            "state_name": "Done",
            "url": None,
        }
    ]
