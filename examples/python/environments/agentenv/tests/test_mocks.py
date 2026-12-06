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

import io
import json
import zipfile

import pytest
from agentenv_protocol import EnvironmentTool
from clock import GatewayClock
from mirage_workspace import MirageWorkspace
from mocks.airtable import Airtable, formula
from mocks.gdocs import GDocs
from mocks.gdrive import GDrive
from mocks.gsheets import GSheets
from mocks.hubspot import HubSpot, kind_of, properties
from mocks.linear import Linear
from services import GATEWAY_TOOLS


def served(*mocks: type) -> set[str]:
    """The MCP tools the mock classes serve.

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
    }


def test_a_service_on_a_mock_is_a_cli_and_a_mount():
    workspace = MirageWorkspace(
        "http://gateway:18765/mcp",
        None,
        GatewayClock(),
        ("linear", "hubspot"),
    )
    config = workspace.config("pat@example.com", None)
    linear = {
        "api_key": "pat@example.com",
        "base_url": "http://linear:8090/graphql",
    }
    assert config["clis"]["linear"]["config"] == linear
    assert config["clis"]["hubspot"]["config"]["base_url"] == (
        "http://hubspot:8090"
    )
    assert config["mounts"]["/linear"] == {"vfs": "linear", "config": linear}
    assert "/hubspot" not in config["mounts"]
    assert config["network"]["allowed_domains"] == [
        "gateway",
        "linear",
        "hubspot",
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
    assert formula(asked, {"selOpen": "Open"}) == (
        "AND({fldStatus} = 'Open', "
        "NOT(IS_BEFORE({fldDue}, '2026-07-01')), "
        "OR({fldUnit} = 'it\\'s', {fldUnit} = 3))"
    )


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


async def test_a_span_counts_back_from_the_worlds_time(monkeypatch):
    linear = Linear(mock=None)

    async def now():
        return "2026-07-05T10:00:00-05:00"

    monkeypatch.setattr(linear.clock, "now", now)
    assert (await linear.since("-P2D")).isoformat() == (
        "2026-07-03T10:00:00-05:00"
    )
    assert (await linear.since("2026-07-01")).isoformat() == (
        "2026-07-01T00:00:00+00:00"
    )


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


def test_linears_labels_are_the_workspaces_and_links_keep_its_key():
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
        "users": [],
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
    assert fixture["organization"] == {"urlKey": "synthetic"}
    assert "organization" not in Linear.fixture({})


def test_the_agents_gws_is_kept_to_what_the_mock_holds():
    workspace = MirageWorkspace(
        "http://gateway:18765/mcp", None, GatewayClock(), ("gdrive",)
    )
    config = workspace.config("pat@example.com", None)
    assert {"gws", "pdftotext"} < set(config["clis"])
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
    ],
)
def test_the_gateway_tools_named_are_the_ones_the_mock_serves(service, mocks):
    assert set(GATEWAY_TOOLS[service]) == served(*mocks)


def test_a_mocked_services_gateway_commands_are_refused_and_others_kept():
    workspace = MirageWorkspace(
        "http://gateway:18765/mcp", None, GatewayClock(), ("linear",)
    )
    refused = workspace.config("pat@example.com", None)["profiles"]
    commands = refused["default"]["commands"]
    assert commands["linear-create-comment"] == "deny"
    assert len(commands) == len(GATEWAY_TOOLS["linear"])
    assert "search-records" not in commands
    assert "slack-send-message" not in commands
