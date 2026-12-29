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

import re
import tomllib
from pathlib import Path

import pytest
from coopbench.variants import (
    DOCUMENTS,
    MOUNTS,
    PROMPT,
    TOOLS_NOTE,
    prompt,
    variant,
    write_eval_variants,
)
from mirage_workspace import command_word
from services import GATEWAY_KEPT, GATEWAY_TOOLS, MOUNTED

TASK = "task-coopbench-star-pm-rz-x01"
PUBLISHED = (
    "Read files with gdrive_read_file; find them with gdrive_search query or "
    "gdrive_search fullText. Read a doc with gdocs_get_document_text or "
    "gdocs_get_document, a sheet with gsheets_get_spreadsheet and "
    "gsheets_values_get. Post with slack_send_message using the "
    "colleague's Slack user id as channel_id and read a channel "
    f"with slack_conversations_history on the same id. {TOOLS_NOTE} Ship it."
)


def published() -> list[dict]:
    rbac = {"task_step_id": f"{TASK}-rbac-reset"}
    return [
        {"id": f"{TASK}-deploy-env", "type": "deploy_env", "depends_on": []},
        {
            "id": f"{TASK}-rbac-reset",
            "type": "modify_env_tool_access",
            "action": "enable",
            "role": "*",
            "tools": ["*"],
            "depends_on": [{"task_step_id": f"{TASK}-deploy-env"}],
        },
        {
            "id": f"{TASK}-sync-clock",
            "type": "sync_env_clock",
            "depends_on": [rbac],
        },
        {
            "id": f"{TASK}-prompt",
            "type": "prompt_agent",
            "system_prompt": PUBLISHED,
            "depends_on": [rbac],
        },
    ]


def test_a_variant_hides_the_envs_tools_and_names_mirages_commands() -> None:
    steps = variant(published())

    assert [s["id"] for s in steps][:3] == [
        f"{TASK}-deploy-env",
        f"{TASK}-rbac-reset",
        f"{TASK}-vfs-hide-shell",
    ]
    hide = steps[2]
    assert (hide["action"], hide["role"], hide["tools"]) == (
        "disable",
        "*",
        ["shell", "code_execute"],
    )
    for s in steps[3:]:
        assert {"task_step_id": hide["id"]} in s["depends_on"]
    said = steps[-1]["system_prompt"]
    assert all(
        old not in said and new in said for old, new in PROMPT if old != new
    )
    assert f"{TOOLS_NOTE}\n\n{DOCUMENTS}{MOUNTS} Ship it." in said
    assert published()[-1]["system_prompt"] == PUBLISHED


def test_a_prompt_that_no_longer_names_a_tool_is_refused() -> None:
    with pytest.raises(
        ValueError, match="no longer names: gsheets_values_get"
    ):
        prompt(PUBLISHED.replace("gsheets_values_get", "gsheets_read"))


def test_each_eval_runs_its_tasks_variants_as_eval_vfs(tmp_path: Path) -> None:
    (tmp_path / "public.toml").write_text(
        '# The public tasks.\ntasks = ["rz-a01", "rz-b02"]\ntype = "suite"\n'
    )
    (tmp_path / "old-vfs.toml").write_text('tasks = ["rz-a01-vfs"]\n')

    written = write_eval_variants(tmp_path, ["rz-a01", "rz-b02"])

    assert written == ["public-vfs"]
    assert tomllib.loads((tmp_path / "public-vfs.toml").read_text()) == {
        "tasks": ["rz-a01-vfs", "rz-b02-vfs"],
        "type": "suite",
    }


@pytest.mark.parametrize(
    "eval_text, refusal",
    [
        ('tasks = ["rz-a01", "rz-c03"]\n', "no variant: \\['rz-c03'\\]"),
        ('id = "e1"\ntasks = ["rz-a01"]\n', "keys besides tasks, type"),
    ],
)
def test_an_eval_its_variant_cannot_copy_is_refused(
    tmp_path: Path, eval_text: str, refusal: str
) -> None:
    (tmp_path / "public.toml").write_text(eval_text)

    with pytest.raises(ValueError, match=refusal):
        write_eval_variants(tmp_path, ["rz-a01"])


def test_the_prompt_says_what_the_mail_folders_leave_out() -> None:
    assert "50 newest emails" in MOUNTS
    assert "20 results unless --max" in MOUNTS


def test_the_prompt_names_no_folder_that_is_not_there() -> None:
    assert set(re.findall(r"/(\w+)", MOUNTS)) & {*GATEWAY_TOOLS} == {*MOUNTED}


def test_the_prompt_names_the_commands_the_clis_have_no_match_for() -> None:
    for name in (
        "gdrive_create_file",
        "gdrive_update_file_content",
        "search_crm_objects",
        "linear_get_issue",
        "slack_create_conversation",
        "slack_upload_file",
        "gcal_respond_to_event",
    ):
        assert name in GATEWAY_KEPT
        assert f"`gateway {command_word(name)}" in MOUNTS


def test_the_prompt_names_what_the_files_json_holds() -> None:
    for name in ("body_text", "thread_id", "field_name", ".gdoc.json"):
        assert name in MOUNTS
