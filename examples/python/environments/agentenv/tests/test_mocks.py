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

import asyncio
import base64
import inspect
import io
import json
import zipfile
from datetime import UTC, date, datetime
from email import message_from_bytes

import httpx
import pytest
from agentenv_protocol import DataPart, EnvironmentTool
from clock import GatewayClock
from mcp.server.fastmcp import FastMCP
from mcp.server.fastmcp.exceptions import ToolError
from mirage_workspace import MirageWorkspace, command_word
from mocks import hubspot as hubspot_module
from mocks import hubspot_pipelines, roster
from mocks import linear_wire as wire
from mocks import service as service_module
from mocks.airtable import (
    Airtable,
    cell,
    choice_names,
    choices_of,
    decode_offset,
    edits,
    encode_offset,
    formula,
    members,
    options,
    ranked,
    rendered,
    search_words,
    sort_key,
    typo_of,
    unless_blank,
    utc,
    window,
)
from mocks.errors import Refused
from mocks.gcal_tools import CalendarTools
from mocks.gdocs import GDocs
from mocks.gdrive import GDrive, indexed, permission_id, text_window
from mocks.gmail_tools import GmailTools
from mocks.google import DOC
from mocks.gsheets import GSheets
from mocks.hubspot import HubSpot, Minter, kind_of, minted_ids, properties
from mocks.linear import Linear, View, patched, words_held
from mocks.main import SERVICES
from mocks.mock import Mock
from mocks.notice import Share
from mocks.service import wire_time
from mocks.slack_tools import SlackTools
from services import GATEWAY_KEPT, GATEWAY_TOOLS, MOUNTED_TOOLS


def served(*mocks: type) -> set[str]:
    """The MCP tools the mock classes serve and the gateway lists.

    Args:
        mocks (type): the mock classes.
    """
    return {
        mark.name
        for mock in mocks
        for klass in mock.__mro__
        for member in vars(klass).values()
        for mark in getattr(member, "__dict__", {}).values()
        if isinstance(mark, EnvironmentTool)
        and not hasattr(member, "_aee_hidden_by_default")
    }


def test_text_that_looks_like_json_reaches_a_tool_as_text() -> None:
    app = Linear(Mock("http://linear")).create_app()
    [found] = [
        t
        for t in app._tool_manager.list_tools()
        if t.name == "linear_list_issues"
    ]
    sent = {"query": "null"}
    assert found.fn_metadata.pre_parse_json(sent) == sent


def test_services_on_mocks_use_their_cli_and_available_mounts():
    workspace = MirageWorkspace(
        "http://gateway:18765/mcp",
        None,
        GatewayClock(),
        ("linear", "hubspot", "airtable"),
    )
    config = workspace.config("pat@example.com", None)
    linear = {
        "api_key": "pat@example.com",
        "base_url": "http://linear:8090/graphql",
    }
    gateway = config["tools"]["gateway"]
    assert gateway["source"] == {"mcp": "http://gateway:18765/mcp"}
    assert gateway["config"]["auth"]["token"] == "pat@example.com"
    assert gateway["interfaces"] == {"cli": True, "mcp": False}
    assert config["tools"]["linear"]["source"] == {"cli": "linear"}
    assert config["tools"]["linear"]["config"] == linear
    assert config["tools"]["hubspot"]["config"]["base_url"] == (
        "http://hubspot:8090"
    )
    assert config["mounts"]["/airtable"] == {
        "vfs": "airtable",
        "config": config["tools"]["airtable"]["config"],
        "mode": "read",
        "read": "bounded",
        "ttl": 1,
    }
    assert not {"/linear", "/hubspot"} & set(config["mounts"])
    assert config["network"]["allowed_domains"] == [
        "gateway",
        "linear",
        "hubspot",
        "airtable",
    ]


def test_a_filter_becomes_a_formula():
    asked = {
        "operator": "and",
        "operands": [
            {"operator": "=", "operands": ["fldStatus", "selOpen"]},
            {
                "operator": ">=",
                "operands": ["fldDue", {"exactDate": "2026-07-01"}],
            },
            {"operator": "isAnyOf", "operands": ["fldUnit", ["it's", 3]]},
        ],
    }
    assert formula(asked, {"fldStatus": {"selOpen": "Open"}}) == (
        "AND(IF(LEN({fldStatus} & ''), {fldStatus} = 'Open', FALSE()), "
        "IF(LEN({fldDue} & ''), NOT(IS_BEFORE({fldDue}, '2026-07-01')), "
        "FALSE()), "
        "IF(LEN({fldUnit} & ''), OR({fldUnit} = 'it\\'s', {fldUnit} = 3), "
        "FALSE()))"
    )


def test_an_empty_airtable_cell_passes_only_a_filter_for_what_it_lacks():
    due = {"exactDate": "2026-07-03"}
    empty = {"operator": "isEmpty", "operands": ["fldN"]}

    assert formula(leaf("!=", "fldD", due), {}) == (
        "IF(LEN({fldD} & ''), NOT(IS_SAME({fldD}, '2026-07-03', 'day')), "
        "TRUE())"
    )
    assert formula(leaf("<", "fldN", 5), {}) == (
        "IF(LEN({fldN} & ''), {fldN} < 5, FALSE())"
    )
    assert formula(empty, {}) == "NOT(LEN({fldN} & ''))"
    assert formula(leaf("=", "fldC", True), {}) == "{fldC}"
    assert formula(leaf("=", "fldC", False), {}) == "NOT({fldC})"


@pytest.mark.parametrize(
    "name, kind",
    [
        ("DEAL", "deals"),
        ("company", "companies"),
        ("contacts", "contacts"),
        ("MEETING_EVENT", "meetings"),
    ],
)
def test_an_object_type_is_spelled_as_hubspot_does(name, kind):
    assert kind_of(name) == kind


def test_a_person_gets_hubspots_own_name_properties():
    given = {"full_name": "Ana Ruiz", "email": "ana@example.com", "city": ""}
    assert properties("contacts", given, "2026-01-01") == {
        "email": "ana@example.com",
        "firstname": "Ana",
        "lastname": "Ruiz",
    }


async def july_fifth() -> str:
    return "2026-07-05T10:00:00-05:00"


async def test_a_span_counts_back_from_the_worlds_time(monkeypatch):
    linear = Linear(mock=None)
    monkeypatch.setattr(linear.clock, "now", july_fifth)
    assert (await linear.since("-P2D")).isoformat() == (
        "2026-07-03T10:00:00-05:00"
    )
    assert (await linear.since("2026-07-01")).isoformat() == (
        "2026-07-01T00:00:00+00:00"
    )


class ClockMock:
    """A mock that takes the clock it is given, or refuses it."""

    def __init__(self, refusing: bool = False) -> None:
        self.refusing = refusing
        self.started: list[str] = []

    async def run_clock(self, now: str) -> None:
        if self.refusing:
            request = httpx.Request("POST", "http://mock/_world/clock")
            httpx.Response(503, request=request).raise_for_status()
        self.started.append(now)


async def nothing(*args: dict) -> None:
    return None


async def no_time() -> str:
    raise httpx.ConnectError("no gateway")


def pat() -> str:
    return "pat@example.com"


async def pat_async() -> str:
    return pat()


def leaf(operator: str, field: str, value: list) -> dict:
    return {"operator": operator, "operands": [field, value]}


async def stub_row(
    issue: dict, view: None, detail: bool, life: None = None
) -> dict:
    return {"id": issue["id"], "description": ""}


def listed(moves: list[dict]) -> dict:
    """An issue's moves as Linear lists them, the newest first.

    Args:
        moves (list[dict]): the moves in the order they were made.
    """
    return {"issue": {"history": {"nodes": moves[::-1]}}}


async def todo_to_done(operation: str, **variables: str | int) -> dict:
    await asyncio.sleep(0)
    moves = [
        move("todo", "prog", "2026-07-01T11:00:00Z"),
        move("prog", "done", "2026-07-01T12:00:00Z"),
    ]
    return listed(moves)


async def refusing_a_property(
    method: str,
    path: str,
    body: dict | None = None,
    params: dict | None = None,
) -> dict:
    if path.endswith("/read"):
        return {"results": [{"id": "1"}]}
    return {"results": [], "errors": [{"message": "Property invalid"}]}


async def making_d1(
    method: str,
    path: str,
    body: dict | None = None,
    params: dict | None = None,
) -> dict:
    return {"documentId": "d1"}


async def refusing_a_batch(
    documentId: str, requests: list[dict], writeControl: dict | None = None
) -> dict:
    raise Refused(400, "bad index")


async def appending_to_q3(
    method: str,
    path: str,
    body: dict | None = None,
    params: dict | None = None,
) -> dict:
    if method == "GET":
        return {"sheets": [{"properties": {"sheetId": 7, "title": "Q3"}}]}
    return {"tableRange": "Q3!A1:B2", "updates": {"updatedRows": 1}}


def no_standard_settings() -> str:
    return ""


async def busy_file(file_id: str) -> dict:
    raise Refused(503, "busy")


def move(source: str, target: str, at: str) -> dict:
    return {
        "fromState": {"id": source},
        "toState": {"id": target},
        "createdAt": at,
    }


async def as_found(ref: str) -> dict:
    return {"id": ref}


async def as_read(issue: dict, comment_id: str) -> dict:
    return {"id": comment_id}


async def as_row(comment: dict, issue: dict) -> dict:
    return {"id": comment["id"], "issue": issue["id"]}


def published(**file):
    given = {
        "id": "f1",
        "name": "Lease",
        "mime_type": "text/plain",
        "description": None,
        "created_time": "2026-06-01T00:00:00Z",
        "modified_time": "2026-06-02T00:00:00Z",
        "owner_email": "ana@acme.test",
        "starred": False,
        "trashed": False,
        "content_path": None,
        "parents": [],
        "shared_roles": None,
        "visibility": "private",
        "visibility_role": None,
    }
    return given | file


def test_the_companys_drive_is_loaded_from_its_archive():
    file = published(
        content_path="leasing/lease.txt",
        shared_roles=[{"email": "ben@acme.test", "role": "writer"}],
        visibility="domain",
        visibility_role="reader",
    )
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as out:
        out.writestr("data.json", json.dumps({"drive_files": [file]}))
        out.writestr("root/leasing/lease.txt", "signed")

    rows = GDrive.fixture(GDrive.parse(archive.getvalue()))
    assert rows["driveFiles"][0]["content"] == "c2lnbmVk"
    assert rows["driveParents"] == [{"childId": "f1", "parentId": "root"}]
    assert [
        (p["role"], p.get("emailAddress"), p.get("domain"))
        for p in rows["permissions"]
    ] == [
        ("owner", "ana@acme.test", None),
        ("writer", "ben@acme.test", None),
        ("reader", None, "acme.test"),
    ]


def test_an_empty_load_names_every_table_a_service_keeps():
    assert set(GSheets.fixture({})) == {
        "spreadsheets",
        "sheetTabs",
        "sheetCells",
    }
    assert not any(GDrive.fixture({}).values())


def test_linears_labels_are_the_workspaces_and_its_key_the_peoples_domain():
    person = {
        "id": "p1",
        "name": "Pat Lee",
        "display_name": "pat",
        "updated_at": "2026-06-01T00:00:00Z",
    }
    data = {
        "teams": [
            {
                "id": "t1",
                "key": "OPS",
                "name": "Operations",
                "description": "",
                "updated_at": "2026-06-01T00:00:00Z",
            }
        ],
        "workflow_states": [],
        "projects": [],
        "users": [
            {**person, "email": "pat@starpm.com", "is_active": True},
            {**person, "id": "p2", "email": "x@other.com", "is_active": False},
        ],
        "issue_labels": [{"id": "l1", "name": "turn"}],
        "issues": [
            {
                "id": "OPS-1",
                "uuid": "u1",
                "team_id": "t1",
                "title": "t",
                "description": "",
                "priority": 0,
                "url": "https://linear.app/synthetic/issue/OPS-1",
                "created_at": "2026-06-01T00:00:00Z",
                "updated_at": "2026-06-01T00:00:00Z",
                "state_id": None,
                "project_id": None,
                "assignee_id": None,
                "creator_id": None,
                "due_date": None,
                "parent_id": None,
                "label_ids": ["l1"],
            }
        ],
    }
    fixture = Linear.fixture(data)
    assert fixture["labels"] == [{"id": "l1", "name": "turn"}]
    assert fixture["teams"][0]["labels"] == []
    assert fixture["organization"] == {"urlKey": "starpm"}
    assert "organization" not in Linear.fixture({})
    reply = {
        "id": "c2",
        "issue_id": "OPS-1",
        "body": "me too",
        "author_id": "p1",
        "created_at": "2026-06-02T00:00:00Z",
        "updated_at": "2026-06-02T00:00:00Z",
        "parent_id": "c1",
    }
    threaded = Linear.fixture({**data, "comments": [reply]})
    [comment] = threaded["teams"][0]["issues"][0]["comments"]
    assert comment["parentId"] == "c1"


async def test_two_overlapping_linear_reads_apply_each_move_once(
    monkeypatch,
):
    linear = Linear(mock=None)
    monkeypatch.setattr(linear, "ask", todo_to_done)
    types = {"todo": "unstarted", "prog": "started", "done": "completed"}
    view = View(types, {}, {}, None, None, "2026-07-01T13:00:00Z")
    issue = {
        "id": "u1",
        "createdAt": "2026-07-01T10:00:00Z",
        "state": {"id": "todo"},
    }

    first, second = await asyncio.gather(
        linear.lifecycle(issue, view), linear.lifecycle(issue, view)
    )

    assert first is second
    assert [
        (s["state"], s["started_at"], s["ended_at"]) for s in first.history
    ] == [
        ("todo", "2026-07-01T10:00:00Z", "2026-07-01T11:00:00Z"),
        ("prog", "2026-07-01T11:00:00Z", "2026-07-01T12:00:00Z"),
        ("done", "2026-07-01T12:00:00Z", None),
    ]
    assert first.stamps["started"] == "2026-07-01T11:00:00Z"


async def test_a_linear_issue_moves_through_every_state_the_mock_recorded(
    monkeypatch,
):
    linear = Linear(mock=None)
    recorded = [
        move("todo", "prog", "2026-07-01T11:00:00Z"),
        move("prog", "done", "2026-07-01T12:00:00Z"),
    ]
    asked = []

    async def ask(operation, **variables):
        asked.append((operation, variables["issueId"]))
        return listed(recorded)

    monkeypatch.setattr(linear, "ask", ask)
    types = {"todo": "unstarted", "prog": "started", "done": "completed"}
    view = View(types, {}, {}, None, None, "2026-07-01T13:00:00Z")
    issue = {
        "id": "u1",
        "createdAt": "2026-07-01T10:00:00Z",
        "updatedAt": "2026-07-01T12:00:00Z",
        "state": {"id": "done"},
    }

    life = await linear.lifecycle(issue, view)
    again = await linear.lifecycle(issue, view)
    segments = len(again.history)

    assert [
        (s["state"], s["started_at"], s["ended_at"]) for s in life.history
    ] == [
        ("todo", "2026-07-01T10:00:00Z", "2026-07-01T11:00:00Z"),
        ("prog", "2026-07-01T11:00:00Z", "2026-07-01T12:00:00Z"),
        ("done", "2026-07-01T12:00:00Z", None),
    ]
    assert life.stamps["started"] == "2026-07-01T11:00:00Z"
    assert life.stamps["completed"] == "2026-07-01T12:00:00Z"
    assert again is life
    assert segments == 3
    assert asked == [("IssueHistory", "u1")] * 2

    recorded.append(move("done", "todo", "2026-07-01T12:00:00Z"))
    stale = await linear.lifecycle(issue, view)

    assert [s["state"] for s in stale.history] == [
        "todo",
        "prog",
        "done",
        "todo",
    ]
    assert stale.stamps["completed"] is None
    assert stale.stamps["started"] is None


async def test_a_linear_row_shows_the_state_its_history_reached(
    monkeypatch,
):
    linear = Linear(mock=None)
    monkeypatch.setattr(linear, "ask", todo_to_done)
    types = {"todo": "unstarted", "done": "completed"}
    states = {"todo": "Todo", "done": "Done"}
    view = View(types, states, {}, None, None, "2026-07-01T13:00:00Z")
    issue = {
        "id": "u1",
        "identifier": "OPS-1",
        "title": "Ship",
        "description": "",
        "priority": 0,
        "createdAt": "2026-07-01T10:00:00Z",
        "updatedAt": "2026-07-01T10:00:00Z",
        "dueDate": None,
        "state": {"id": "todo", "name": "Todo"},
        "labels": {"nodes": []},
    }

    row = await linear.row(issue, view, detail=False)

    assert (row["status"], row["statusType"]) == ("Done", "completed")
    assert row["completedAt"] == "2026-07-01T12:00:00Z"


async def test_a_linear_reply_joins_the_thread_of_the_comment_it_answers(
    monkeypatch,
):
    linear = Linear(mock=None)
    known = {
        "c1": {"id": "c1", "parent": None, "issue": {"id": "u1"}},
        "c2": {"id": "c2", "parent": {"id": "c1"}, "issue": {"id": "u1"}},
    }
    sent = []

    async def ask(operation, **variables):
        sent.append((operation, variables))
        if operation == "Comment":
            return {"comment": known.get(variables["id"])}
        return {"commentCreate": {"comment": {"id": "c3"}}}

    monkeypatch.setattr(linear, "ask", ask)
    monkeypatch.setattr(linear, "found", as_found)
    monkeypatch.setattr(linear, "comment", as_read)
    monkeypatch.setattr(linear, "comment_row", as_row)

    answered = await linear.linear_create_comment(body="me too", parentId="c2")
    created = sent[-1]
    await linear.linear_create_comment(body="top", issueId="u9")

    assert answered == {"id": "c3", "issue": "u1"}
    assert created == (
        "CommentCreate",
        {"input": {"issueId": "u1", "parentId": "c1", "body": "me too"}},
    )
    assert sent[-1] == (
        "CommentCreate",
        {"input": {"issueId": "u9", "body": "top"}},
    )
    with pytest.raises(ValueError, match="Parent comment 'c9' not found"):
        await linear.linear_create_comment(body="x", parentId="c9")
    with pytest.raises(ValueError, match="issueId is required"):
        await linear.linear_create_comment(body="x")


@pytest.mark.parametrize(
    "services",
    [
        ("gdrive", "gmail", "gcal"),
        ("gcal", "gmail", "gdrive"),
    ],
)
def test_the_agents_gws_is_at_googles_address(services):
    config = MirageWorkspace(
        "http://gateway:18765/mcp",
        None,
        GatewayClock(),
        services,
    ).config("pat@example.com", None)
    google = "http://gdrive:8090"
    assert config["tools"]["gws"]["config"]["api_base"] == google
    mounted = config["mounts"]["/gmail"]["config"]["api_base"]
    assert mounted == "http://gmail:8090"


def test_the_agents_gws_is_kept_to_what_the_mock_holds():
    workspace = MirageWorkspace(
        "http://gateway:18765/mcp", None, GatewayClock(), ("gdrive",)
    )
    config = workspace.config("pat@example.com", None)
    assert {"gws", "pdftotext"} < set(config["tools"])
    assert config["mounts"]["/gdrive"]["config"]["refresh_token"] == (
        "default:pat@example.com"
    )
    refused = config["profiles"]["default"]["commands"]["gws"]
    assert refused["gmail"] == "deny" and "drive" not in refused


@pytest.mark.parametrize(
    "service,mocks",
    [
        ("linear", (Linear,)),
        ("airtable", (Airtable,)),
        ("hubspot", (HubSpot,)),
        ("gdrive", (GDrive, GDocs, GSheets)),
        ("slack", (SlackTools,)),
        ("gmail", (GmailTools,)),
        ("gcal", (CalendarTools,)),
    ],
)
def test_the_gateway_tools_named_are_the_ones_the_mock_serves(service, mocks):
    assert set(GATEWAY_TOOLS[service]) == served(*mocks)


def test_the_kept_and_the_filed_tools_are_among_them():
    every = {name for names in GATEWAY_TOOLS.values() for name in names}
    filed = {name for tools in MOUNTED_TOOLS.values() for name in tools}
    assert {*GATEWAY_KEPT, *filed} <= every
    assert not filed & {*GATEWAY_KEPT}


def test_a_mocked_services_gateway_commands_are_refused_and_others_kept():
    workspace = MirageWorkspace(
        "http://gateway:18765/mcp", None, GatewayClock(), ("linear",)
    )
    refused = workspace.config("pat@example.com", None)["profiles"]
    commands = refused["default"]["commands"]["gateway"]
    assert commands["linear-create-issue"] == {
        "decision": "deny",
        "reason": "use the linear command",
    }
    assert set(commands) == {
        command_word(name)
        for name in set(GATEWAY_TOOLS["linear"]) - set(GATEWAY_KEPT)
    }
    assert "search-records" not in commands
    assert "slack-send-message" not in commands


def test_a_linear_issue_link_and_branch_follow_the_benchmarks_server():
    title = "Mesa Vista 4A balcony guardrail: post rotted at base"

    assert wire.workspace_slug(["a@starpm.com", "b@starpm.com", "c@x.io"]) == (
        "starpm"
    )
    assert wire.issue_url("starpm", "OPS-185", title) == (
        "https://linear.app/starpm/issue/OPS-185/"
        "mesa-vista-4a-balcony-guardrail-post-rotted-at-base"
    )
    assert wire.branch_name(
        wire.actor_handle({"display_name": "alicia", "email": "a@x.com"}),
        "OPS-185",
        title,
    ) == ("alicia/ops-185-mesa-vista-4a-balcony-guardrail-post-rotted-at-base")
    assert wire_time("2026-07-01T21:59:12.126Z", "America/Chicago") == (
        "2026-07-01T16:59:12-05:00"
    )
    assert wire_time("2026-07-01T21:59:12Z", None) == "2026-07-01T21:59:12Z"


def test_a_linear_list_row_cuts_a_long_description_and_marks_it():
    row = wire.capped({"description": "x" * 500}, None, 448)

    assert row["description"] == "x" * 448 + wire.TRUNCATED
    assert row["descriptionLength"] == 500
    assert "description" not in wire.capped({"description": "abc"}, 0)


def test_a_linear_issue_restamps_and_keeps_history_as_it_moves():
    types = {"todo": "unstarted", "doing": "started", "done": "completed"}
    life = wire.Lifecycle.created("todo", "unstarted", "2026-07-01T10:00:00Z")

    life.follow("doing", "2026-07-01T11:00:00Z", types)
    life.follow("done", "2026-07-01T12:00:00Z", types)
    life.follow("doing", "2026-07-01T13:00:00Z", types)

    assert [s["state"] for s in life.history] == [
        "todo",
        "doing",
        "done",
        "doing",
    ]
    assert life.history[0]["ended_at"] == "2026-07-01T11:00:00Z"
    assert life.stamps == {
        "started": "2026-07-01T11:00:00Z",
        "completed": None,
        "canceled": None,
    }
    assert (
        life.minutes("2026-07-01T10:00:00Z", "2026-07-01T13:30:59Z", types)
        == 30
    )


def test_a_seeded_linear_issue_gets_its_segment_from_its_stamp_when_it_moves():
    types = {"done": "completed", "todo": "unstarted"}
    stamps = {
        "started": None,
        "completed": "2026-06-19T10:40:00-05:00",
        "canceled": None,
    }
    life = wire.Lifecycle("done", stamps, [])

    life.follow("todo", "2026-07-01T17:00:00-05:00", types)

    assert life.history[0] == {
        "state": "done",
        "started_at": "2026-06-19T10:40:00-05:00",
        "ended_at": "2026-07-01T17:00:00-05:00",
    }
    assert life.stamps["completed"] is None


async def test_a_linear_search_keeps_what_linears_own_search_finds(
    monkeypatch,
):
    linear = Linear(mock=None)
    issues = [
        {"id": u, "updatedAt": f"2026-07-0{n}T00:00:00Z", "priority": 0}
        for n, u in ((1, "u1"), (2, "u2"), (3, "u3"))
    ]
    asked = []

    async def under_teams(kind):
        return issues

    async def ask(operation, **variables):
        asked.append((operation, variables["term"]))
        return {"searchIssues": {"nodes": [{"id": "u1"}, {"id": "u3"}]}}

    monkeypatch.setattr(linear, "under_teams", under_teams)
    monkeypatch.setattr(linear, "ask", ask)
    monkeypatch.setattr(linear, "view", nothing)
    monkeypatch.setattr(linear, "row", stub_row)
    found = await linear.linear_list_issues(query="rail post")

    assert asked == [("IssueSearch", "rail post")]
    assert [i["id"] for i in found["issues"]] == ["u3", "u1"]


def test_a_linear_document_search_counts_the_words_a_document_holds():
    document = {"title": "Turn checklist", "content": "Paint and keys"}

    assert words_held(document, "CHECK keys lock") == 2
    assert words_held(document, "lock") == 0
    assert words_held({"title": None, "content": None}, "keys") == 0


async def test_a_linear_document_listing_ranks_a_search_and_takes_archived(
    monkeypatch,
):
    linear = Linear(mock=None)
    view = View({}, {}, {}, None, None, "")
    documents = [
        {
            "id": "d1",
            "title": "Vendor list",
            "content": "Painters",
            "updatedAt": "2026-06-02T15:00:00.000Z",
        },
        {
            "id": "d2",
            "title": "Turn checklist",
            "content": "Paint and keys",
            "updatedAt": "2026-06-01T15:00:00.000Z",
        },
        {
            "id": "d3",
            "title": "Budget",
            "content": None,
            "updatedAt": "2026-06-04T15:00:00.000Z",
        },
        {
            "id": "d4",
            "title": "Paint colors",
            "content": None,
            "updatedAt": "2026-06-03T15:00:00.000Z",
        },
        {"id": "d5", "title": "Notes", "content": None, "updatedAt": None},
    ]

    async def teams():
        return [{"id": "t1"}]

    async def current_view():
        return view

    async def ask(operation, **variables):
        return {"documents": {"nodes": documents}}

    monkeypatch.setattr(linear, "teams", teams)
    monkeypatch.setattr(linear, "view", current_view)
    monkeypatch.setattr(linear, "ask", ask)
    every = await linear.linear_list_documents(includeArchived=True)
    found = await linear.linear_list_documents(query="paint keys")

    assert [d["id"] for d in every["documents"]] == [
        "d3",
        "d4",
        "d1",
        "d2",
        "d5",
    ]
    assert [d["id"] for d in found["documents"]] == ["d2", "d4", "d1"]


def test_a_linear_patch_edits_in_place_or_refuses_an_unclear_anchor():
    text = "Hold 4A. Hold until QC."

    edited = patched(
        text,
        [{"op": "replace", "old_string": "QC.", "new_string": "QC passes."}],
    )

    assert edited == "Hold 4A. Hold until QC passes."
    assert patched(text, [{"op": "append", "text": "!"}]).endswith("!")
    with pytest.raises(ValueError, match="occurs 2 times"):
        patched(
            text,
            [{"op": "replace", "old_string": "Hold", "new_string": "Keep"}],
        )


def test_a_hubspot_record_is_placed_in_the_benchmarks_pipelines():
    assert hubspot_pipelines.placed("deals", "Leasing", "qualifiedtobuy") == (
        "default",
        "qualifiedtobuy",
    )
    renewals, stage = hubspot_pipelines.placed(
        "deals", "Renewals", "closedwon"
    )
    assert renewals == str(
        hubspot_pipelines.mint("pipeline", "pipeline:deals:Renewals")
    )
    assert stage == str(
        hubspot_pipelines.mint("stage", "stage:deals:Renewals:closedwon")
    )
    assert hubspot_pipelines.placed("tickets", None, "closed") == ("0", "4")
    assert (
        hubspot_pipelines.deal_flags("closedwon")["hs_is_closed_won"] == "true"
    )


def test_a_drive_permission_has_the_id_the_benchmarks_server_derives():
    sheet = "1DzwmzdCnpRpwLpiyO7jlDhIdldXScH0jEcVDK1GaYhA"

    owner = permission_id(sheet, "owner", "Teresa.Wood@starpm.com")
    domain = permission_id(sheet, "domain")

    assert owner == "5229b0688669"
    assert (
        permission_id("another-file", "owner", "teresa.wood@starpm.com")
        == owner
    )
    assert domain == "9f842bc156d3"


def test_a_drive_read_of_part_of_a_file_carries_its_paging():
    assert text_window("abcdef", 0, None) is None
    assert text_window("abcdef", 2, 3) == {
        "offset": 2,
        "length": 3,
        "totalLength": 6,
        "truncated": True,
        "text": "cde",
    }
    assert indexed(b"Rent\x00 roll", "text/plain") == "Rent roll"


def test_a_drive_file_shows_its_own_description_and_a_size_its_bytes_keep():
    drive = GDrive(mock=None)
    drive.published = {"f1": published(size=999, description="old")}
    drive.lengths = {"f1": 4}
    file = {
        "id": "f1",
        "name": "Lease",
        "mimeType": "text/plain",
        "size": "4",
        "description": "new",
    }

    assert drive.shown(file)["description"] == "new"
    assert drive.shown(file)["size"] == "999"
    assert drive.shown({**file, "size": "12"})["size"] == "12"
    assert "description" not in drive.shown({**file, "description": ""})


BROOKE = "Bearer default:brooke@starpm.com"
TRACKER = {
    "id": "f1",
    "name": "Availability tracker",
    "mimeType": "application/vnd.google-apps.spreadsheet",
    "webViewLink": "https://mock/f1",
}


class Delivered:
    """Stand-in notices that keep each share they were asked to email."""

    def __init__(self) -> None:
        self.shares: list[tuple[Share, datetime]] = []

    async def deliver(self, share: Share, at: datetime) -> list[str]:
        self.shares.append((share, at))
        return [share.grantee]


def tracker_as_brooke(request: httpx.Request) -> httpx.Response:
    assert request.headers["authorization"] == BROOKE
    return httpx.Response(200, json=TRACKER)


@pytest.mark.parametrize("up", ["..", "%2e%2E", "."])
async def test_an_id_never_climbs_out_of_the_api(up):
    seen = []

    def answer(request: httpx.Request) -> httpx.Response:
        seen.append(request.url.path)
        return httpx.Response(200, json={"access_token": "t"})

    mock = Mock("http://gdrive")
    mock.http = httpx.AsyncClient(
        base_url="http://gdrive", transport=httpx.MockTransport(answer)
    )
    drive = GDrive(mock)
    drive.user = lambda: "pat@x.com"
    path = f"/drive/v3/files/{up}/_world/rows/files"
    with pytest.raises(Refused):
        await drive.request("DELETE", path)
    assert [path for path in seen if path != "/token"] == []


def recorded_drive() -> tuple[GDrive, list[httpx.Request]]:
    sent = []

    def answer(request: httpx.Request) -> httpx.Response:
        if request.url.path != "/token":
            sent.append(request)
        return httpx.Response(200, json={**TRACKER, "access_token": "t"})

    mock = Mock("http://gdrive")
    mock.http = httpx.AsyncClient(
        base_url="http://gdrive", transport=httpx.MockTransport(answer)
    )
    drive = GDrive(mock)
    drive.user = lambda: "pat@x.com"
    return drive, sent


@pytest.mark.parametrize(
    "asked, made, media",
    [
        ({"mimeType": DOC}, DOC, "text/plain"),
        ({"driveMimeType": DOC}, DOC, "text/plain"),
        (
            {"mimeType": "text/markdown", "driveMimeType": DOC},
            DOC,
            "text/markdown",
        ),
        ({"mimeType": "application/pdf"}, "application/pdf", None),
    ],
)
async def test_a_drive_file_is_made_with_its_content_in_one_request(
    asked, made, media
):
    drive, sent = recorded_drive()

    content = base64.b64encode(b"Rent\r\n--due").decode()
    await drive.gdrive_create_file("Lease", content, **asked)

    [upload] = [r for r in sent if r.method != "GET"]
    assert upload.method == "POST"
    assert upload.url.path == "/upload/drive/v3/files"
    assert upload.url.params["uploadType"] == "multipart"
    kind = upload.headers["content-type"]
    message = message_from_bytes(
        f"Content-Type: {kind}\r\n\r\n".encode() + upload.content
    )
    about, body = message.get_payload()
    assert json.loads(about.get_payload())["mimeType"] == made
    assert body.get_content_type() == (media or made)
    assert body.get_payload(decode=True) == b"Rent\r\n--due"


async def test_a_drive_file_of_unreadable_content_is_not_made():
    drive, sent = recorded_drive()

    with pytest.raises(ValueError):
        await drive.gdrive_create_file("Lease", "!!!")

    assert [r for r in sent if r.method != "GET"] == []


async def test_a_docs_new_content_is_sent_as_text():
    drive, sent = recorded_drive()

    await drive.gdrive_update_file_content("f1", "aGk=", DOC)

    [upload] = [r for r in sent if r.method != "GET"]
    assert upload.headers["content-type"] == "text/plain"


def drive_with_tracker() -> GDrive:
    mock = Mock("http://gdrive")
    mock.http = httpx.AsyncClient(
        base_url="http://gdrive",
        transport=httpx.MockTransport(tracker_as_brooke),
    )
    drive = GDrive(mock)
    drive.notices = Delivered()
    return drive


async def test_a_drive_share_emails_the_grantee_the_benchmarks_link(
    monkeypatch,
):
    drive = drive_with_tracker()
    link = "https://docs.google.com/spreadsheets/d/S1/edit"
    drive.published = {"f1": published(web_view_link=link)}
    monkeypatch.setattr(drive.clock, "now", july_fifth)
    grant = {
        "type": "user",
        "role": "writer",
        "emailAddress": "ali@starpm.com",
    }

    await drive.shared(BROOKE, "f1", grant, {"emailMessage": "For Thursday"})

    assert drive.notices.shares == [
        (
            Share(
                actor="brooke@starpm.com",
                grantee="ali@starpm.com",
                role="writer",
                title="Availability tracker",
                mime_type="application/vnd.google-apps.spreadsheet",
                link=link,
                note="For Thursday",
            ),
            datetime(2026, 7, 5, 15, 0, 0, tzinfo=UTC),
        )
    ]


@pytest.mark.parametrize(
    "grant, query",
    [
        (
            {"type": "user", "role": "reader", "emailAddress": "a@x"},
            {"sendNotificationEmail": "false"},
        ),
        ({"type": "anyone", "role": "reader"}, {}),
        ({"type": "domain", "role": "reader", "domain": "starpm.com"}, {}),
        ({"type": "user", "role": "owner", "emailAddress": "a@x"}, {}),
    ],
)
async def test_a_drive_share_that_names_no_one_to_email_sends_none(
    grant, query
):
    drive = drive_with_tracker()

    await drive.shared(BROOKE, "f1", grant, query)

    assert drive.notices.shares == []


async def test_a_drive_share_naming_no_role_emails_as_the_mocks_reader():
    drive = drive_with_tracker()

    await drive.shared(
        BROOKE, "f1", {"type": "user", "emailAddress": "a@x"}, {}
    )

    [(share, _)] = drive.notices.shares
    assert share.role == "reader"


async def bare_file(file_id: str) -> dict:
    return {"id": file_id}


async def test_the_share_tool_passes_on_whether_to_email(monkeypatch):
    drive = GDrive(mock=None)
    sent = []

    async def call(method, path, body=None, params=None):
        sent.append(params)
        return {"id": "p1"}

    monkeypatch.setattr(drive, "call", call)
    monkeypatch.setattr(drive, "file", bare_file)
    await drive.gdrive_share_file("f1", "a@x", sendNotificationEmail=False)
    await drive.gdrive_share_file("f1", "a@x")

    assert sent[0]["sendNotificationEmail"] == "false"
    assert "sendNotificationEmail" not in sent[1]


async def test_a_hubspot_owner_is_found_by_the_slug_the_data_names(
    monkeypatch,
):
    hubspot = HubSpot(mock=None)
    hubspot.ids = {"owner:owner_ana": "81"}
    rows = [
        {"id": "81", "firstName": "Ana", "lastName": "Ruiz", "email": "a@x"},
        {"id": "82", "firstName": "Ben", "lastName": "Ode", "email": "b@x"},
    ]

    async def owners():
        return rows

    monkeypatch.setattr(hubspot, "owners", owners)
    found = await hubspot.search_owners(ownerIds=["owner_ana"])
    numbered = await hubspot.search_owners(ownerIds=[82])

    assert [o["ownerId"] for o in found["owners"]] == [81]
    assert [o["ownerId"] for o in numbered["owners"]] == [82]


async def test_a_linear_listing_leaves_out_an_archived_issue_unless_asked(
    monkeypatch,
):
    linear = Linear(mock=None)
    linear.published = {
        "issues": {"u1": {"is_archived": True}, "u2": {"is_archived": False}}
    }
    issues = [
        {"id": u, "updatedAt": f"2026-07-0{n}T00:00:00Z", "priority": 0}
        for n, u in ((1, "u1"), (2, "u2"), (3, "u3"))
    ]

    async def under_teams(kind):
        return issues

    monkeypatch.setattr(linear, "under_teams", under_teams)
    monkeypatch.setattr(linear, "view", nothing)
    monkeypatch.setattr(linear, "row", stub_row)
    kept = await linear.linear_list_issues()
    every = await linear.linear_list_issues(includeArchived=True)

    assert [i["id"] for i in kept["issues"]] == ["u3", "u2"]
    assert [i["id"] for i in every["issues"]] == ["u3", "u2", "u1"]


async def test_a_linear_state_filter_reads_the_state_its_history_reached(
    monkeypatch,
):
    linear = Linear(mock=None)
    types = {"todo": "unstarted", "done": "completed"}
    view = View(types, {"todo": "Todo", "done": "Done"}, {}, None, None, "")
    issues = [
        {
            "id": u,
            "createdAt": "2026-07-01T10:00:00Z",
            "updatedAt": f"2026-07-0{n}T10:00:00Z",
            "priority": 0,
            "state": {"id": "todo", "name": "Todo"},
        }
        for n, u in ((1, "u1"), (2, "u2"))
    ]
    history = {"u1": [move("todo", "done", "2026-07-03T12:00:00Z")], "u2": []}

    async def under_teams(kind):
        return issues

    async def current_view():
        return view

    async def ask(operation, **variables):
        return listed(history[variables["issueId"]])

    monkeypatch.setattr(linear, "under_teams", under_teams)
    monkeypatch.setattr(linear, "view", current_view)
    monkeypatch.setattr(linear, "ask", ask)
    monkeypatch.setattr(linear, "row", stub_row)
    unstarted = await linear.linear_list_issues(state="unstarted")
    done = await linear.linear_list_issues(state="Done")

    assert [i["id"] for i in unstarted["issues"]] == ["u2"]
    assert [i["id"] for i in done["issues"]] == ["u1"]


async def test_a_load_and_a_reset_put_the_mock_back_on_the_gateways_clock(
    monkeypatch,
):
    clock = ClockMock()
    linear = Linear(mock=clock)
    seen = []

    async def load(data):
        seen.append(data)

    monkeypatch.setattr(linear, "load", load)
    monkeypatch.setattr(linear.clock, "now", july_fifth)
    await linear.add([DataPart(data={"issues": []})])
    await linear.reset()

    assert seen == [{"issues": []}, {}]
    assert clock.started == [await july_fifth()] * 2
    assert linear.mark is not None


async def test_a_reset_fails_when_the_mock_refuses_the_gateways_time(
    monkeypatch,
):
    linear = Linear(mock=ClockMock(refusing=True))
    monkeypatch.setattr(linear, "load", nothing)
    monkeypatch.setattr(linear.clock, "now", july_fifth)

    with pytest.raises(httpx.HTTPStatusError, match="503"):
        await linear.reset()


async def test_a_reset_leaves_a_silent_gateway_to_the_follower(monkeypatch):
    clock = ClockMock()
    linear = Linear(mock=clock)
    monkeypatch.setattr(linear, "load", nothing)
    monkeypatch.setattr(linear.clock, "now", no_time)

    await linear.reset()

    assert (clock.started, linear.mark) == ([], None)


async def test_the_clock_follower_outlives_a_gateway_answer_with_no_time(
    monkeypatch,
):
    linear = Linear(mock=None)
    calls = []

    async def tick():
        calls.append(len(calls))
        if len(calls) == 1:
            raise KeyError("virtual_time")
        raise asyncio.CancelledError

    monkeypatch.setattr(linear, "tick", tick)
    monkeypatch.setattr(service_module, "CLOCK_SECONDS", 0)
    with pytest.raises(asyncio.CancelledError):
        await linear.follow()

    assert calls == [0, 1]


async def test_a_clock_sync_restarts_a_follower_that_ended(monkeypatch):
    linear = Linear(mock=None)
    ended = asyncio.get_running_loop().create_future()
    ended.set_result(None)
    linear.following = ended
    monkeypatch.setattr(linear, "tick", nothing)

    await linear.sync_time("http://gateway/clock/time")
    restarted = linear.following
    restarted.cancel()

    assert restarted is not ended


async def test_a_google_sign_in_the_mock_forgot_is_made_again(monkeypatch):
    tokens, answers = [], [401, 200, 403]

    def answer(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/token":
            tokens.append(request.url.path)
            return httpx.Response(200, json={})
        return httpx.Response(answers.pop(0), json={"ok": True})

    mock = Mock("http://gdrive")
    mock.http = httpx.AsyncClient(
        base_url="http://gdrive", transport=httpx.MockTransport(answer)
    )
    docs = GDocs(mock)
    monkeypatch.setattr(docs, "user", pat)
    docs.signed_in.add(await pat_async())

    answered = await docs.request("GET", "/v1/documents/d1")
    with pytest.raises(Refused) as refused:
        await docs.request("GET", "/v1/documents/d1")

    assert answered.json() == {"ok": True}
    assert len(tokens) == 1
    assert refused.value.status == 403


async def test_a_hubspot_change_to_a_missing_record_writes_nothing(
    monkeypatch,
):
    hubspot = HubSpot(mock=None)
    sent = []

    async def call(method, path, body=None, params=None):
        sent.append(path.rsplit("/", 1)[1])
        return {"results": [], "errors": [{"category": "OBJECT_NOT_FOUND"}]}

    monkeypatch.setattr(hubspot, "call", call)
    change = {
        "objects": [
            {"objectType": "deals", "objectId": "deal_x", "properties": {}}
        ]
    }

    with pytest.raises(ValueError, match="Object not found. objectId: deal_x"):
        await hubspot.manage_crm_objects(updateRequest=change)

    assert sent == ["read"]


def test_a_loaded_hubspot_association_links_both_records(monkeypatch):
    monkeypatch.setattr(
        hubspot_module, "standard_settings", no_standard_settings
    )
    stamp = "2026-07-01T10:00:00Z"
    data = {
        "objects": [
            {
                "id": slug,
                "object_type": kind,
                "properties": {},
                "created_at": stamp,
                "updated_at": stamp,
            }
            for slug, kind in (
                ("contact_ana", "contacts"),
                ("deal_q3", "deals"),
            )
        ],
        "associations": [{"from_id": "contact_ana", "to_id": "deal_q3"}],
    }
    ids = minted_ids(data)
    ana, q3 = ids["object:contact_ana"], ids["object:deal_q3"]

    links = HubSpot.fixture(data)["links"]

    assert sorted(
        (link["fromKind"], link["fromId"], link["toKind"], link["toId"])
        for link in links
    ) == sorted(
        [("contacts", ana, "deals", q3), ("deals", q3, "contacts", ana)]
    )


@pytest.mark.parametrize(
    ("given", "read"),
    (
        ("2026-06-05", "2026-06-05T04:00:00.000Z"),
        ("2026-01-05", "2026-01-05T05:00:00.000Z"),
        ("2026-06-05T09:15:00-05:00", "2026-06-05T14:15:00.000Z"),
        ("2026-06-05T09:15:00Z", "2026-06-05T09:15:00.000Z"),
        ("2026-06-05T09:15:00", "2026-06-05T09:15:00.000Z"),
        ("2026-06-05 09:15:00", "2026-06-05T09:15:00.000Z"),
    ),
)
def test_a_loaded_hubspot_time_is_in_utc_and_a_day_begins_in_the_accounts_zone(
    monkeypatch, given, read
):
    monkeypatch.setattr(
        hubspot_module, "standard_settings", no_standard_settings
    )
    kinds = {"deals": "closedate", "notes": "createdate"}
    data = {
        "account_timezone": "America/New_York",
        "properties": [
            {"object_type": kind, "name": name, "type": form}
            for kind, dated in kinds.items()
            for name, form in (
                (dated, "datetime"),
                ("lead_date", "datetime"),
                ("body", "string"),
            )
        ],
        "objects": [
            {
                "id": kind,
                "object_type": kind,
                "properties": {
                    name: given,
                    "lead_date": "",
                    "body": "2026-06-05",
                    "type": "EMAIL",
                },
                "created_at": given,
                "updated_at": given,
            }
            for kind, name in kinds.items()
        ],
    }

    deal, email = HubSpot.fixture(data)["records"]

    assert deal["properties"] == {
        "closedate": read,
        "body": "2026-06-05",
        "type": "EMAIL",
        **hubspot_pipelines.deal_flags(None),
        "pipeline": "default",
    }
    assert email["properties"] == {
        "hs_email_text": "2026-06-05",
        "hs_timestamp": read,
    }
    for record in (deal, email):
        assert (record["createdAt"], record["updatedAt"]) == (read, read)


def test_the_hubspot_account_is_the_one_the_data_names(monkeypatch):
    monkeypatch.setattr(
        hubspot_module, "standard_settings", no_standard_settings
    )
    data = {"portal_id": 90210, "account_timezone": "America/New_York"}

    named, unnamed = (
        [s["data"] for s in settings if s["kind"] == "account"]
        for settings in (
            HubSpot.fixture(data)["settings"],
            HubSpot.fixture({})["settings"],
        )
    )

    assert named == [{"portalId": 90210, "timeZone": "America/New_York"}]
    assert unnamed == []


async def test_a_hubspot_filters_operator_is_taken_in_either_case(monkeypatch):
    hubspot = HubSpot(mock=None)
    sent = []

    async def call(method, path, body):
        sent.append(body["filterGroups"])
        return {"results": [], "total": 0}

    monkeypatch.setattr(hubspot, "call", call)
    named = {"propertyName": "firstname", "value": "Ana"}
    filters = [
        {**named, "operator": "eq"},
        {**named, "operator": "GTE"},
        named,
    ]

    await hubspot.search_crm_objects(
        "contacts", filterGroups=[{"filters": filters}]
    )

    assert sent == [
        [
            {
                "filters": [
                    {**named, "operator": "EQ"},
                    {**named, "operator": "GTE"},
                    named,
                ]
            }
        ]
    ]


async def test_a_hubspot_record_the_mock_refuses_is_reported(monkeypatch):
    hubspot = HubSpot(mock=None)
    monkeypatch.setattr(hubspot, "call", refusing_a_property)
    change = {
        "objects": [{"objectType": "deals", "objectId": "1", "properties": {}}]
    }

    with pytest.raises(ValueError, match="Property invalid"):
        await hubspot.manage_crm_objects(updateRequest=change)


async def test_a_document_whose_text_is_refused_is_not_left_empty(
    monkeypatch,
):
    docs = GDocs(mock=None)
    deleted = []

    async def request(method, path, headers=None, **sent):
        deleted.append((method, path))

    monkeypatch.setattr(docs, "call", making_d1)
    monkeypatch.setattr(docs, "gdocs_batch_update", refusing_a_batch)
    monkeypatch.setattr(docs, "request", request)

    with pytest.raises(Refused, match="bad index"):
        await docs.gdocs_create_document(title="Notes", bodyText="hi")

    assert deleted == [("DELETE", "/drive/v3/files/d1")]


async def test_a_sheets_append_that_landed_answers_when_its_time_does_not(
    monkeypatch,
):
    sheets = GSheets(mock=None)
    monkeypatch.setattr(sheets, "call", appending_to_q3)
    monkeypatch.setattr(sheets, "file", busy_file)
    added = await sheets.gsheets_values_append("s1", "Q3!A1", [["a", "b"]])

    assert (added["sheetId"], added["updates"], added["modifiedTime"]) == (
        7,
        {"updatedRows": 1},
        None,
    )


def test_an_airtable_load_keeps_a_zero_and_a_multiple_selection():
    number = {"type": "number"}
    picks = {
        "type": "multipleSelects",
        "options": {"choices": [{"id": "selA", "name": "backend"}]},
    }
    held = [cell(picks, ["backend", "infra"]), cell(picks, [{"name": "ux"}])]

    assert cell(number, 0) == 0.0
    assert cell({"type": "percent"}, 0.25) == 0.25
    assert cell({"type": "rating"}, 4) == 4.0
    assert cell(number, None) is None
    assert cell({"type": "checkbox"}, False) is None
    assert held == [["backend", "infra"], ["ux"]]
    assert options(picks, [*held, None]) == {
        "choices": [
            {"id": "selA", "name": "backend"},
            {"id": "sel00000000000001", "name": "infra"},
            {"id": "sel00000000000002", "name": "ux"},
        ]
    }


def test_an_airtable_membership_filter_reads_what_each_cell_holds():
    fields = [
        {"id": "fldL", "name": "Blocks", "type": "multipleRecordLinks"},
        {"id": "fldT", "name": "Tags", "type": "multipleSelects"},
        {"id": "fldN", "name": "Name", "type": "singleLineText"},
    ]
    records = [
        {"id": "rec1", "fields": {"Blocks": ["recA", "recB"], "Tags": ["x"]}},
        {"id": "rec2", "fields": {"Blocks": ["recC"]}},
        {"id": "rec3", "fields": {}},
    ]
    cells = members(fields, records)

    assert set(cells) == {"fldL", "Blocks", "fldT", "Tags"}
    assert formula(leaf("hasAnyOf", "fldL", ["recB"]), {}, None, cells) == (
        "OR(RECORD_ID() = 'rec1')"
    )
    assert formula(leaf("isNoneOf", "fldL", ["recB"]), {}, None, cells) == (
        "OR(RECORD_ID() = 'rec2', RECORD_ID() = 'rec3')"
    )
    assert formula(
        leaf("hasAllOf", "Blocks", ["recA", "recB"]), {}, None, cells
    ) == ("OR(RECORD_ID() = 'rec1')")
    assert formula(
        leaf("hasAnyOf", "fldT", ["selX"]),
        {"fldT": {"selX": "x"}},
        None,
        cells,
    ) == ("OR(RECORD_ID() = 'rec1')")
    assert formula(leaf("hasAnyOf", "fldL", ["recZ"]), {}, None, cells) == (
        "FALSE()"
    )
    assert formula(leaf("isAnyOf", "fldN", ["a"]), {}, None, cells) == (
        unless_blank("{fldN}", "isAnyOf", "OR({fldN} = 'a')")
    )


async def test_an_airtable_sort_names_its_field_by_fieldid():
    server = FastMCP("airtable")
    server.add_tool(Airtable.list_records_for_table)

    (listed,) = await server.list_tools()
    with pytest.raises(ToolError, match=r"sort\.0\.fieldId\s+Field required"):
        await server.call_tool(
            listed.name, {"sort": [{"field": "Service Date"}]}
        )
    with pytest.raises(ToolError, match=r"sort\.0\.order\s+Extra inputs"):
        await server.call_tool(
            listed.name, {"sort": [{"fieldId": "a", "order": "desc"}]}
        )

    sort = listed.inputSchema["$defs"]["Sort"]
    assert sort["required"] == ["fieldId"]
    assert sort["properties"]["direction"]["enum"] == ["asc", "desc"]


def test_an_airtable_cursor_counts_the_records_before_its_page():
    assert decode_offset(encode_offset(1000)) == 1000
    assert decode_offset(None) == 0
    order = {"Open": 0, "Done": 1}
    keys = sorted(["Done", None, "Open"], key=lambda v: sort_key(v, order))
    assert keys == [None, "Open", "Done"]


def test_an_airtable_record_time_is_utc_to_the_second():
    assert utc("2026-01-05T09:00:00-06:00") == "2026-01-05T15:00:00.000Z"
    assert utc("2026-07-01T21:59:19.154Z") == "2026-07-01T21:59:19.000Z"


def test_an_airtable_date_window_counts_days_from_the_worlds_today():
    today = date(2026, 7, 1)
    tree = {
        "operator": "isWithin",
        "operands": ["fldD", {"mode": "pastNumberOfDays", "numberOfDays": 7}],
    }

    assert window({"mode": "nextNumberOfDays", "numberOfDays": 3}, today) == (
        date(2026, 7, 1),
        date(2026, 7, 3),
    )
    assert window({"mode": "pastWeek"}, today) == (date(2026, 6, 24), today)
    exact = {"mode": "exactDate", "exactDate": "2026-07-03"}
    same = {"operator": "=", "operands": ["fldD", exact]}
    assert formula(same, {}) == (
        "IF(LEN({fldD} & ''), IS_SAME({fldD}, '2026-07-03', 'day'), FALSE())"
    )
    assert formula(tree, {}, today) == (
        "IF(LEN({fldD} & ''), AND(NOT(IS_BEFORE({fldD}, '2026-06-24')), "
        "NOT(IS_AFTER({fldD}, '2026-07-01'))), FALSE())"
    )


def test_a_filter_with_no_operator_ands_its_operands():
    tree = {"operands": [{"operator": "=", "operands": ["fldS", "selOpen"]}]}

    assert formula(tree, {"fldS": {"selOpen": "Open"}}) == (
        "AND(IF(LEN({fldS} & ''), {fldS} = 'Open', FALSE()))"
    )


def test_an_airtable_choice_id_names_an_option_of_its_own_field():
    fields = [
        {
            "id": "fldA",
            "name": "Status",
            "type": "singleSelect",
            "options": {"choices": [{"id": "sel0", "name": "Open"}]},
        },
        {
            "id": "fldB",
            "name": "Risk",
            "type": "singleSelect",
            "options": {"choices": [{"id": "sel0", "name": "Blocked"}]},
        },
    ]
    names = choice_names(fields)

    assert formula(leaf("isAnyOf", "fldA", ["sel0"]), names) == (
        unless_blank("{fldA}", "isAnyOf", "OR({fldA} = 'Open')")
    )
    assert formula(leaf("isAnyOf", "Risk", ["sel0"]), names) == (
        unless_blank("{Risk}", "isAnyOf", "OR({Risk} = 'Blocked')")
    )
    named_like_an_id = [
        *fields,
        {"id": "fldC", "name": "fldA", "type": "text"},
    ]
    assert formula(
        leaf("isAnyOf", "fldA", ["sel0"]), choice_names(named_like_an_id)
    ) == unless_blank("{fldA}", "isAnyOf", "OR({fldA} = 'Open')")


def test_an_airtable_select_answers_with_its_choice():
    table = {
        "fields": [
            {
                "name": "Status",
                "type": "singleSelect",
                "options": {
                    "choices": [
                        {
                            "id": "selOpen",
                            "name": "Open",
                            "color": "blueLight2",
                        }
                    ]
                },
            },
            {"name": "Notes", "type": "multilineText"},
        ]
    }
    record = {"id": "rec1", "fields": {"Status": "Open", "Notes": "Open"}}

    shown = rendered(record, choices_of(table))

    assert shown["fields"] == {
        "Status": {"id": "selOpen", "name": "Open", "color": "blueLight2"},
        "Notes": "Open",
    }


def test_an_airtable_search_takes_words_as_airtables_own_search_does():
    assert search_words('"Mesa Vista" and the 4A, unit.') == [
        "mesa",
        "vista",
        "4a",
        "unit",
    ]
    assert search_words("the of and") == []
    assert edits("vista", "vitsa") == 1
    assert edits("breezeway", "reezewey") == 2
    assert typo_of("vistx", "vista")
    assert not typo_of("4b", "4a")
    assert typo_of("eezeway", "breezeway")
    assert not typo_of("ezeway", "breezeway")


def test_an_airtable_search_wants_every_word_in_one_field():
    records = [
        {"id": "recOld", "createdTime": "2026-01-01T00:00:00.000Z"},
        {"id": "recNew", "createdTime": "2026-02-01T00:00:00.000Z"},
        {"id": "recWord", "createdTime": "2026-03-01T00:00:00.000Z"},
    ]
    texts = {
        "recOld": ["mesa vistas 4a", "torres"],
        "recNew": ["mesa vistas 12a", "delgado"],
        "recWord": ["mesa vista 4a", "delgado"],
    }

    def found(*words: str) -> list[str]:
        return [r["id"] for r in ranked(records, texts, list(words))]

    assert found("vista") == ["recWord", "recOld", "recNew"]
    assert found("4a", "vi") == ["recOld", "recWord"]
    assert found("vi", "4a") == []
    assert found("vistx", "4a") == ["recWord"]
    assert found("mesa", "delgado") == []
    assert found("delg") == ["recNew", "recWord"]
    assert found("palmas") == []
    assert found() == []


def test_a_hubspot_record_gets_the_id_the_benchmarks_server_mints():
    minter = Minter()

    deal = minter.mint("object", "object:deal_f6283b5c04379a67bfd00025")
    again = Minter().mint("object", "object:deal_f6283b5c04379a67bfd00025")

    assert deal == again == 470988055050
    assert (
        minter.mint("object", "object:deal_f6283b5c04379a67bfd00025") != deal
    )


def test_a_google_service_rosters_everyone_its_data_names():
    drive = {
        "drive_users": [{"email": "Pat@Example.com"}],
        "drive_files": [
            {
                "owner_email": " pat@example.com",
                "shared_with_emails": ["sam@example.com", "SAM@example.com"],
            },
            {"owner_email": "lee@example.com", "shared_with_emails": None},
        ],
    }
    docs = {
        "docs_documents": [
            {"owner_email": "kim@example.com", "shared_with_emails": []}
        ]
    }

    assert roster.rows(GDrive.accounts(drive)) == {
        "pat@example.com": "Pat@Example.com",
        "sam@example.com": "sam@example.com",
        "lee@example.com": "lee@example.com",
    }
    assert list(GDocs.accounts(docs)) == ["kim@example.com"]
    assert list(GSheets.accounts({})) == []


def test_the_roster_is_kept_in_the_schema_the_env_gives_the_service():
    url = (
        "postgresql://u:p@servicedb:5432/agentenv"
        "?options=-c%20search_path%3D%22gdrive%22,public"
    )

    assert roster.database(url) == (
        "postgresql://u:p@servicedb:5432/agentenv",
        "gdrive",
    )


async def test_a_service_outside_an_env_keeps_no_roster(monkeypatch):
    monkeypatch.delenv("DATABASE_URL", raising=False)

    assert await roster.record("gdrive", ["pat@example.com"]) == 0


async def test_hubspots_owners_are_read_page_by_page(monkeypatch):
    hubspot = HubSpot(Mock("http://hubspot:8090"))
    asked = []

    async def call(method, path, params):
        asked.append(params)
        if "after" in params:
            return {"results": [{"id": "2"}]}
        return {"results": [{"id": "1"}], "paging": {"next": {"after": "2"}}}

    monkeypatch.setattr(hubspot, "call", call)

    assert [o["id"] for o in await hubspot.owners()] == ["1", "2"]
    assert asked == [{"limit": 100}, {"limit": 100, "after": "2"}]


async def test_every_page_of_many_owners_is_read(monkeypatch):
    owners = [
        {
            "id": f"owner_{n}",
            "email": f"o{n}@x.com",
            "first_name": "O",
            "last_name": str(n),
            "is_active": True,
        }
        for n in range(250)
    ]
    monkeypatch.setattr("mocks.hubspot.standard_settings", lambda: "")
    hubspot = HubSpot(Mock("http://hubspot:8090"))
    settings = hubspot.fixture({"owners": owners})["settings"]
    held = [s["data"] for s in settings if s["kind"] == "owners"]
    asked = []

    async def call(method, path, params):
        """A page as the mock cuts it: the rows from an ID on, as seeded."""
        asked.append(params)
        assert len(asked) <= 3
        left = [o for o in held if int(o["id"]) >= int(params.get("after", 0))]
        page, rest = left[: params["limit"]], left[params["limit"] :]
        more = {"paging": {"next": {"after": rest[0]["id"]}}} if rest else {}
        return {"results": page, **more}

    monkeypatch.setattr(hubspot, "call", call)

    found = [o["email"] for o in await hubspot.owners()]
    assert sorted(found) == sorted(o["email"] for o in owners)
    assert len(asked) == 3


async def test_a_share_that_names_no_one_is_refused_before_it_is_made():
    drive = GDrive(mock=None)

    with pytest.raises(ValueError, match="needs emailAddress"):
        await drive.gdrive_share_file("f1")


def test_drive_passes_mail_and_calendars_on_to_the_envs_that_have_them():
    served = GDrive(mock=None).proxy(httpx.AsyncClient(base_url="http://up"))

    assert {at: str(c.base_url) for at, c in served.elsewhere.items()} == {
        "/calendar/": "http://gcalendar:8090",
        "/gmail/": "http://gmail:8090",
    }


async def test_a_doc_exports_as_text_and_as_a_pdf():
    seen: list[str] = []

    def answer(request: httpx.Request) -> httpx.Response:
        seen.append(request.url.params["mimeType"])
        return httpx.Response(200, content=b"%PDF-1.4")

    mock = httpx.AsyncClient(
        base_url="http://up", transport=httpx.MockTransport(answer)
    )
    client = httpx.AsyncClient(
        base_url="http://gdrive:8090",
        transport=httpx.ASGITransport(app=GDrive(mock=None).proxy(mock)),
    )
    url = "/drive/v3/files/f1/export"

    text = await client.get(url, params={"mimeType": "text/plain"})
    pdf = await client.get(url, params={"mimeType": "application/pdf"})

    assert (text.status_code, pdf.status_code) == (200, 200)
    assert pdf.content == b"%PDF-1.4"
    assert seen == ["text/plain", "application/pdf"]


@pytest.mark.parametrize(
    "asked, kind, held",
    [
        (None, "text/markdown", ("text", "rent due")),
        ("application/pdf", "application/pdf", ("data", "cmVudCBkdWU=")),
    ],
)
async def test_a_doc_is_read_as_text_or_as_the_pdf_it_asks_for(
    asked, kind, held
):
    def answer(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/export"):
            assert request.url.params["mimeType"] == kind
            return httpx.Response(200, content=b"rent due")
        doc = {"id": "f1", "name": "Notice", "mimeType": DOC}
        return httpx.Response(200, json={**doc, "access_token": "t"})

    mock = Mock("http://gdrive")
    mock.http = httpx.AsyncClient(
        base_url="http://gdrive", transport=httpx.MockTransport(answer)
    )
    drive = GDrive(mock)
    drive.user = lambda: "pat@x.com"

    read = await drive.gdrive_read_file("f1", exportMimeType=asked)

    assert (read["mimeType"], read.get(held[0])) == (kind, held[1])


@pytest.mark.parametrize("name", SERVICES)
def test_every_service_starts_as_main_starts_it(name: str):
    service = SERVICES[name](Mock("http://mock", spawned=True))
    inspect.signature(service.serve).bind()
    assert service._build_card().name != type(service).__name__
