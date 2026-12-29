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
import tomllib
from pathlib import Path

PROMPT = (
    (
        "slack_send_message using the colleague's Slack user id as channel_id",
        "slack api chat.postMessage using the colleague's Slack user id as "
        "channel",
    ),
    (
        "slack_conversations_history on the same id",
        "cat on the chat.jsonl of its newest day, under "
        "/slack/dms/<their Slack name>__<its id>",
    ),
    ("gdrive_read_file", "pdftotext"),
    ("gdrive_search query", "gws drive files list name contains"),
    ("gdrive_search fullText", "gws drive files list fullText contains"),
    (
        "gdocs_get_document_text or gdocs_get_document",
        "gws drive files export (as text/plain, with -o naming each output)",
    ),
    ("gsheets_get_spreadsheet", "gws sheets spreadsheets get"),
    ("gsheets_values_get", "gws sheets spreadsheets values get"),
)
TOOLS_NOTE = "Colleagues answer on their own time, not instantly."
DOCUMENTS = (
    "The CLIs registered in this workspace and how to call them are in "
    "/SKILL.md; the virtual filesystem layout of this workspace is in /VFS.md. "
    "The shell has jq, rg, awk and sed, and no Python or Node."
)
MOUNTS = (
    " Airtable's bases and tables are files under /airtable, and Drive's files "
    "under /gdrive: list, read and search them there with shell commands, and "
    "use the CLIs for filtered queries and for changes. "
    "Linear and the calendars have no files: read them with `linear` and "
    "`gws calendar`. "
    "Slack's channels and direct messages are under /slack, each day a folder "
    "whose chat.jsonl has its messages and whose threads folder has the "
    "replies (a direct message's folder ends in its D id and is there from "
    "the first message on), and the Gmail mailbox is under /gmail, by label "
    "and day; those days are in UTC. `slack api search.messages query=` finds "
    "a word across all of Slack faster than grep does. A label under /gmail "
    "lists its 50 newest emails alone, and grep there misses the older ones: "
    "`gws gmail +triage --query` searches the whole mailbox (20 results "
    "unless --max asks for more) and `gws gmail +read --id` opens one. "
    "An email's file is JSON with its text in body_text and its thread in "
    "thread_id; /airtable/bases/<base>/<table>/table.json names each field in "
    "field_name. A .gdoc.json or .gsheet.json file is Google's whole JSON, "
    "often very long: `gws drive files export` gives a document as text and "
    "`gws sheets spreadsheets values get` a sheet's cells. "
    "Write a Drive file's content, such as a text file's, with "
    "`gateway gdrive-create-file` and `gateway gdrive-update-file-content`, "
    "which take it in base64. `gateway search-crm-objects --query` finds a "
    "word in HubSpot's records, and `gateway linear-get-issue` has an issue's "
    "estimate, state history and start and completion dates. "
    "Send Slack messages with `slack api chat.postMessage` and email with "
    "`gws gmail +send`, `+reply` and `+forward`, and change anything else in "
    "Slack, Gmail or Calendar with `slack` and `gws` too. The gateway has "
    "what those can't do, such as `gateway slack-create-conversation`, "
    "`gateway slack-upload-file` and `gateway gcal-respond-to-event`. A "
    "gateway command that a CLI or these files replace, such as "
    "`gateway slack-send-message`, is refused, and one refused command stops "
    "the whole line it is on."
)
# The vfs env's own tools, which the published company has no counterpart of.
TOOLS = ["shell", "code_execute"]
SUFFIX = "-vfs"
# The keys an eval carries that its variant keeps; agent-env's ``id``
# names one eval, so a copy can't share it.
EVAL_KEYS = ("tasks", "type")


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
    return text.replace(TOOLS_NOTE, f"{TOOLS_NOTE}\n\n{DOCUMENTS}{MOUNTS}")


def variant(steps: list[dict]) -> list[dict]:
    """A published task's Mirage variant: the task as published, but
    with the vfs env's own tools (``TOOLS``) hidden from every role, so
    the colleagues and the judge see the tools they see upstream, and
    with the solver's prompt naming Mirage's commands (``prompt``).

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
        "tools": TOOLS,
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


def write_eval_variants(evals: Path, names: list[str]) -> list[str]:
    """Write each eval beside it as ``<eval>-vfs.toml``, running the
    variants of its tasks, so ``--eval public-vfs`` runs them all as
    ``--eval public`` runs the published ones. An eval naming a task with
    no variant, or with an ``id`` of its own, is refused.

    Args:
        evals (Path): the bundle's ``evals`` folder.
        names (list[str]): the tasks that have variants.
    """
    written = []
    for path in sorted(evals.glob("*.toml")):
        if path.stem.endswith(SUFFIX):
            continue
        config = tomllib.loads(path.read_text())
        if set(config) - set(EVAL_KEYS):
            raise ValueError(f"{path} has keys besides {', '.join(EVAL_KEYS)}")
        missing = [t for t in config["tasks"] if t not in names]
        if missing:
            raise ValueError(f"{path} names tasks with no variant: {missing}")
        lines = [
            f"tasks = {json.dumps([t + SUFFIX for t in config['tasks']])}"
        ]
        if "type" in config:
            lines.append(f"type = {json.dumps(config['type'])}")
        (evals / f"{path.stem}{SUFFIX}.toml").write_text(
            "\n".join(lines) + "\n"
        )
        written.append(f"{path.stem}{SUFFIX}")
    return written
