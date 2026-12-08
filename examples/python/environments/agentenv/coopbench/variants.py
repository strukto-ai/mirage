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

import copy
import json
from pathlib import Path

PROMPT = (
    ("slack_send_message", "gateway slack-send-message"),
    ("slack_conversations_history", "gateway slack-conversations-history"),
    ("gdrive_read_file", "pdftotext"),
    ("gdrive_search query", "gws drive files list name contains"),
    ("gdrive_search fullText", "gws drive files list fullText contains"),
    (
        "gdocs_get_document_text or gdocs_get_document",
        "gws docs documents get",
    ),
    ("gsheets_get_spreadsheet", "gws sheets spreadsheets get"),
    ("gsheets_values_get", "gws sheets spreadsheets values get"),
)
TOOLS_NOTE = "Colleagues answer on their own time, not instantly."
DOCUMENTS = (
    "The CLIs registered in this workspace and how to call them are in "
    "/SKILL.md; the virtual filesystem layout of this workspace is in /VFS.md."
)
SUFFIX = "-vfs"


def prompt(text: str) -> str:
    """The solver's prompt with each gateway tool it names that Mirage
    stands in for named as the command that does the same in Mirage
    (``PROMPT``), and the two files that describe those commands and
    files after its note on how tools are called. Nothing else changes.

    Args:
        text (str): the published prompt.
    """
    for old, new in PROMPT:
        if text.count(old) != 1:
            raise ValueError(f"the published prompt no longer names: {old}")
        text = text.replace(old, new)
    if text.count(TOOLS_NOTE) != 1:
        raise ValueError(f"the published prompt no longer says: {TOOLS_NOTE}")
    return text.replace(TOOLS_NOTE, f"{TOOLS_NOTE}\n\n{DOCUMENTS}")


def variant(steps: list[dict]) -> list[dict]:
    """A published task's Mirage variant: the task as published, but
    with the vfs env's own ``shell`` tool, which the published company
    has no counterpart of, hidden from every role, so the colleagues and
    the judge see the tools they see upstream, and with the solver's
    prompt naming Mirage's commands (``prompt``).

    Args:
        steps (list[dict]): the published task's steps.
    """
    steps = copy.deepcopy(steps)
    prefix = steps[0]["id"].rsplit("-deploy-env", 1)[0]
    by = {s["id"]: s for s in steps}
    rbac = f"{prefix}-rbac-reset"
    hide = {
        **by[rbac],
        "id": f"{prefix}-vfs-hide-shell",
        "action": "disable",
        "role": "*",
        "tools": ["shell"],
        "depends_on": [{"task_step_id": rbac}],
    }
    steps.insert(steps.index(by[rbac]) + 1, hide)
    for s in steps:
        if s["id"] != hide["id"] and {"task_step_id": rbac} in s["depends_on"]:
            s["depends_on"].append({"task_step_id": hide["id"]})
        if s.get("type") == "prompt_agent":
            s["system_prompt"] = prompt(s["system_prompt"])
    return steps


def write_variants(tasks: Path) -> list[str]:
    """Write each published task's variant beside it, as
    ``<task>-vfs.json``.

    Args:
        tasks (Path): the bundle's ``tasks`` folder.
    """
    names = sorted(
        p.stem for p in tasks.glob("rz-*.json") if not p.stem.endswith(SUFFIX)
    )
    for name in names:
        steps = json.loads((tasks / f"{name}.json").read_text())
        written = json.dumps(variant(steps), indent=1)
        (tasks / f"{name}{SUFFIX}.json").write_text(written)
    return names
