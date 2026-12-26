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

import pytest
from aioresponses import aioresponses

from mirage.commands.cli.builtin.ntn.api import api
from mirage.commands.cli.builtin.ntn.auth.token import token
from mirage.commands.cli.builtin.ntn.datasources.query import query
from mirage.commands.cli.builtin.ntn.datasources.resolve import resolve
from mirage.commands.cli.builtin.ntn.failure import HintedAPIError
from mirage.commands.cli.builtin.ntn.files.list import files_list
from mirage.commands.cli.builtin.ntn.pages.create import create
from mirage.commands.cli.builtin.ntn.pages.edit import edit
from mirage.commands.cli.builtin.ntn.pages.get import get
from mirage.commands.cli.builtin.ntn.pages.trash import trash
from mirage.commands.cli.builtin.ntn.util import notion_transport
from mirage.commands.cli.builtin.ntn.whoami import whoami, whoami_row
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.core.notion.client import NotionClient
from mirage.core.notion.config import NotionConfig
from mirage.core.notion.constants import API_VERSION
from mirage.core.notion.transport import NotionAPIError
from mirage.io.types import materialize
from mirage.types import MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.files import Files
from tests.fixtures.aioresponses_patch import patch_aioresponses
from tests.fixtures.notion_workspace import (
    CHILDREN,
    DATA_SOURCE,
    DATABASE,
    DB,
    PAGE,
    QUERY,
    ROW,
    SEARCH,
    SOURCE,
    TOP,
)

patch_aioresponses()

# The client of the lines refused before any call reaches Notion.
NOTION = NotionClient(NotionConfig(api_key="secret"))
PAGES = "/v1/pages"
MARKDOWN = "/v1/pages/:id/markdown"
USERS_ME = "/v1/users/me"
# The unit world's integration bot and its workspace.
BOT = "e0000000-0000-4000-8000-000000000001"
WORKSPACE = "e0000000-0000-4000-8000-000000000002"

USER_OWNED = {
    "id": "ID",
    "name": "NAME",
    "type": "bot",
    "bot": {
        "owner": {
            "type": "user",
            "user": {
                "id": "OWNERID",
                "name": "OWNERNAME",
                "type": "person",
                "person": {"email": "e@x.com"},
            },
        },
        "workspace_id": "WSID",
        "workspace_name": "WSNAME",
    },
}


async def _json(out):
    return json.loads(await materialize(out))


async def _text(out):
    return (await materialize(out)).decode()


@pytest.mark.asyncio
async def test_pages_get_renders_markdown_with_frontmatter(notion_client):
    # Top1's body is one paragraph.
    out, _io = await get(notion_client, [], [TOP], Context())
    assert await _text(out) == "---\ntitle: Top1\n---\n\ntop body\n"

    out, _io = await get(
        notion_client, [], [TOP], Context(flags={"json": True})
    )
    payload = await _json(out)
    assert payload["markdown"]["object"] == "page_markdown"
    assert payload["page"]["id"] == TOP


# One property of each kind the frontmatter reduces, and the frontmatter
# the real ntn 0.21.9 printed for this very page.
EVERY_KIND = {
    "object": "page",
    "id": TOP,
    "properties": {
        "Name": {"type": "title", "title": [{"plain_text": "Row"}]},
        "Status": {"type": "status", "status": {"name": "Done"}},
        "Owner": {"type": "created_by", "created_by": {"id": "u1"}},
        "Tags": {
            "type": "multi_select",
            "multi_select": [{"name": "a"}, {"name": "b"}],
        },
        "People": {"type": "people", "people": [{"id": "p1", "name": "Ann"}]},
        "Empty": {"type": "multi_select", "multi_select": []},
        "Files": {"type": "files", "files": [{"name": "f.pdf"}]},
        "Rel": {"type": "relation", "relation": [{"id": "r1"}]},
        "Score": {
            "type": "formula",
            "formula": {"type": "number", "number": 3},
        },
        "Roll": {
            "type": "rollup",
            "rollup": {"type": "number", "number": 2.5},
        },
        "Done": {"type": "checkbox", "checkbox": True},
        "Count": {"type": "number", "number": 7},
        "When": {"type": "date", "date": {"start": "2026-02-03", "end": None}},
        "Url": {"type": "url", "url": None},
        "Note": {
            "type": "rich_text",
            "rich_text": [{"plain_text": "multi\nline"}],
        },
    },
}
EVERY_KIND_FRONTMATTER = (
    "---\n"
    "Count: 7\n"
    "Done: true\n"
    "Empty: []\n"
    "Files:\n- f.pdf\n"
    "Name: Row\n"
    "Note: |-\n  multi\n  line\n"
    "Owner: u1\n"
    "People:\n- Ann\n"
    "Rel:\n- r1\n"
    "Roll: 2.5\n"
    "Score: 3\n"
    "Status: Done\n"
    "Tags:\n- a\n- b\n"
    "Url: null\n"
    "When:\n  end: null\n  start: 2026-02-03\n"
    "---\n\n"
    "the body"
)


@pytest.mark.asyncio
async def test_pages_get_reduces_every_property_kind_like_ntn(
    notion_workspace, notion_client
):
    await notion_workspace.run.answer_next(
        "GET",
        MARKDOWN,
        200,
        {"object": "page_markdown", "id": TOP, "markdown": "the body"},
    )
    await notion_workspace.run.answer_next("GET", PAGE, 200, EVERY_KIND)
    out, _io = await get(notion_client, [], [TOP], Context())
    assert await _text(out) == EVERY_KIND_FRONTMATTER


@pytest.mark.asyncio
async def test_pages_get_needs_a_positional_id():
    with pytest.raises(UsageError, match="page id is required"):
        await get(NOTION, [], [], Context())


@pytest.mark.asyncio
async def test_pages_create_posts_markdown_and_prints_the_id(
    notion_workspace, notion_client
):
    out, _io = await create(
        notion_client,
        [],
        [],
        Context(flags={"content": "# Hi", "parent": f"page:{TOP}"}),
    )
    assert await notion_workspace.run.bodies("POST", PAGES) == [
        {"markdown": "# Hi", "parent": {"page_id": TOP}}
    ]
    printed = await _text(out)
    page = await notion_workspace.get("pages", printed.rstrip("\n"))
    assert printed == f"{page['id']}\n"
    assert page["parent"]["page_id"] == TOP


@pytest.mark.asyncio
async def test_pages_create_maps_every_parent_kind(
    notion_workspace, notion_client
):
    for spec in (f"database:{DB}", f"data-source:{SOURCE}"):
        await create(
            notion_client,
            [],
            [],
            Context(flags={"content": "#", "parent": spec}),
        )
    bodies = await notion_workspace.run.bodies("POST", PAGES)
    assert [body["parent"] for body in bodies] == [
        {"database_id": DB},
        {"data_source_id": SOURCE},
    ]


@pytest.mark.asyncio
async def test_pages_create_refuses_a_malformed_parent():
    with pytest.raises(UsageError, match="--parent must be"):
        await create(
            NOTION, [], [], Context(flags={"content": "#", "parent": "nope:X"})
        )


@pytest.mark.asyncio
async def test_pages_edit_replaces_the_body(notion_workspace, notion_client):
    out, _io = await edit(
        notion_client, [], [TOP], Context(flags={"content": "# New"})
    )
    assert await notion_workspace.run.bodies("PATCH", MARKDOWN) == [
        {"type": "replace_content", "replace_content": {"new_str": "# New"}}
    ]
    assert await _text(out) == f"{TOP}\n"
    body = await notion_workspace.run.call("GET", f"/v1/pages/{TOP}/markdown")
    assert body["markdown"] == "# New\n"


@pytest.mark.asyncio
async def test_pages_trash_refuses_without_yes(
    notion_workspace, notion_client
):
    out, io = await trash(notion_client, [], [TOP], Context())
    assert out is None
    assert io.exit_code == 1
    assert "non-interactive" in (await materialize(io.stderr)).decode()
    assert await notion_workspace.run.requests() == []

    _out, io = await trash(
        notion_client, [], [TOP], Context(flags={"yes": True})
    )
    assert await notion_workspace.run.bodies("PATCH", PAGE) == [
        {"in_trash": True}
    ]
    assert (await materialize(io.stderr)).decode() == "✔ Page trashed\n"
    assert (await notion_workspace.get("pages", TOP))["in_trash"] is True


@pytest.mark.asyncio
async def test_datasources_resolve_lists_stubs(notion_client):
    out, _io = await resolve(notion_client, [], [DB], Context())
    assert await _text(out) == f"{SOURCE}\tTasks\n"

    out, _io = await resolve(
        notion_client, [], [DB], Context(flags={"json": True})
    )
    assert (await _json(out))["data_sources"][0]["name"] == "Tasks"


@pytest.mark.asyncio
async def test_datasources_query_sorts_columns_by_name(
    notion_workspace, notion_client
):
    # Notion answers a row's cells in schema order, so a column added last
    # that sorts first shows the sort: Area, empty on Row-A, leads.
    await notion_workspace.run.call(
        "PATCH",
        f"/v1/data_sources/{SOURCE}",
        json={"properties": {"Area": {"rich_text": {}}}},
    )
    out, _io = await query(
        notion_client,
        [],
        [SOURCE],
        Context(flags={"limit": 5, "sort": ["Priority desc"]}),
    )
    assert await notion_workspace.run.bodies("POST", QUERY) == [
        {
            "page_size": 5,
            "sorts": [{"property": "Priority", "direction": "descending"}],
        }
    ]
    assert await _text(out) == f"{ROW}\t\tRow-A\t2\n"


@pytest.mark.asyncio
async def test_datasources_query_takes_columns_from_the_rows(
    notion_workspace, notion_client
):
    # Upstream derives the columns from the page objects it got back, not
    # from the data source's schema, so a result set that does not cover
    # the schema prints narrower. A row created from Markdown alone holds
    # only its title column, and on its own it prints as `<id>\t<title>`
    # rather than as one title among blanks; the query is answered so.
    row = await notion_workspace.get("pages", ROW)
    row["properties"] = {"Name": row["properties"]["Name"]}
    await notion_workspace.run.answer_next(
        "POST",
        QUERY,
        200,
        {
            "object": "list",
            "results": [row],
            "has_more": False,
            "next_cursor": None,
        },
    )
    out, _io = await query(notion_client, [], [SOURCE], Context(flags={}))
    assert await _text(out) == f"{ROW}\tRow-A\n"


@pytest.mark.asyncio
async def test_datasources_query_reports_the_next_cursor(
    notion_workspace, notion_client
):
    await notion_workspace.run.call(
        "POST",
        PAGES,
        json={
            "parent": {"data_source_id": SOURCE},
            "properties": {
                "Name": {"title": [{"text": {"content": "Row-B"}}]}
            },
        },
    )
    first = await notion_workspace.run.call(
        "POST", f"/v1/data_sources/{SOURCE}/query", json={"page_size": 1}
    )
    _out, io = await query(
        notion_client, [], [SOURCE], Context(flags={"limit": 1})
    )
    assert (await materialize(io.stderr)).decode() == (
        "\nMore results available. Use --start-cursor "
        f"{first['next_cursor']} to continue.\n"
    )


@pytest.mark.asyncio
async def test_datasources_query_follows_a_database_id(
    notion_workspace, notion_client
):
    await query(notion_client, [], [DB], Context())
    assert await notion_workspace.paths(DATA_SOURCE) == [
        f"/v1/data_sources/{DB}",
        f"/v1/data_sources/{SOURCE}",
    ]
    assert await notion_workspace.paths(DATABASE) == [f"/v1/databases/{DB}"]


@pytest.mark.asyncio
async def test_datasources_query_passes_its_window_and_prints_json(
    notion_workspace, notion_client
):
    # The cursor is a made-up one, so the fake's answer is armed: what is
    # checked is the request the line sends.
    await notion_workspace.run.answer_next(
        "POST",
        QUERY,
        200,
        {
            "object": "list",
            "results": [],
            "has_more": False,
            "next_cursor": None,
        },
    )
    out, _io = await query(
        notion_client,
        [],
        [SOURCE],
        Context(flags={"sort": ["Name"], "start_cursor": "c1", "json": True}),
    )
    assert (await _json(out))["object"] == "list"
    assert await notion_workspace.run.bodies("POST", QUERY) == [
        {
            "page_size": 25,
            "sorts": [{"property": "Name", "direction": "ascending"}],
            "start_cursor": "c1",
        }
    ]


@pytest.mark.asyncio
async def test_datasources_query_refuses_a_limit_under_one():
    with pytest.raises(UsageError, match="--limit"):
        await query(NOTION, [], [SOURCE], Context(flags={"limit": 0}))


@pytest.mark.asyncio
async def test_a_filter_file_needs_a_workspace():
    with pytest.raises(UsageError, match="--filter-file needs a workspace"):
        await query(
            NOTION,
            [],
            [SOURCE],
            Context(flags={"filter_file": [PathSpec.from_str_path("/f")]}),
        )


@pytest.mark.asyncio
async def test_a_filter_file_rides_in_the_body(
    notion_workspace, notion_client
):
    with Workspace({"/": RAMVFS()}, mode=MountMode.WRITE) as ws:
        files = Files(ws.dispatch, ws._namespace.readers(lambda _s: None))
        path = PathSpec.from_str_path("/filter.json")
        await files.write(path, b'{"property": "Name", "title": {}}')
        await query(
            notion_client,
            [],
            [SOURCE],
            Context(flags={"filter_file": [path]}, vfs=files),
        )
    assert (await notion_workspace.run.bodies("POST", QUERY))[0]["filter"] == {
        "property": "Name",
        "title": {},
    }


@pytest.mark.asyncio
async def test_an_id_that_is_neither_source_nor_database_is_hinted(
    notion_client,
):
    missing = "00000000-0000-4000-8000-000000000009"
    with pytest.raises(HintedAPIError):
        await query(notion_client, [], [missing], Context())


@pytest.mark.asyncio
async def test_a_failure_other_than_a_miss_is_not_retried_as_a_database(
    notion_workspace, notion_client
):
    await notion_workspace.run.answer_next(
        "GET",
        DATA_SOURCE,
        403,
        {"object": "error", "status": 403, "code": "restricted_resource"},
    )
    with pytest.raises(NotionAPIError) as caught:
        await query(notion_client, [], [SOURCE], Context())
    assert caught.value.status == 403
    assert await notion_workspace.count(DATABASE) == 0


@pytest.mark.asyncio
async def test_a_database_lookup_failure_other_than_a_miss_is_raised(
    notion_workspace, notion_client
):
    await notion_workspace.run.answer_next(
        "GET",
        DATABASE,
        500,
        {"object": "error", "status": 500, "code": "internal_server_error"},
    )
    missing = "00000000-0000-4000-8000-000000000009"
    with pytest.raises(NotionAPIError) as caught:
        await query(notion_client, [], [missing], Context())
    assert caught.value.status == 500
    assert not isinstance(caught.value, HintedAPIError)


@pytest.mark.asyncio
async def test_a_database_without_data_sources_is_refused(
    notion_workspace, notion_client
):
    await notion_workspace.run.answer_next(
        "GET", DATABASE, 200, {"object": "database", "data_sources": []}
    )
    missing = "00000000-0000-4000-8000-000000000009"
    with pytest.raises(UsageError, match=f"database {missing} has no data"):
        await query(notion_client, [], [missing], Context())


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "leaf,message",
    [
        (resolve, "database id is required"),
        (edit, "page id is required"),
        (trash, "page id is required"),
    ],
    ids=["datasources-resolve", "pages-edit", "pages-trash"],
)
async def test_a_missing_id_is_refused(leaf, message):
    with pytest.raises(UsageError, match=message):
        await leaf(NOTION, [], [], Context(flags={"content": "x"}))


@pytest.mark.asyncio
async def test_pages_create_and_edit_print_the_api_object_under_json(
    notion_client,
):
    out, _io = await create(
        notion_client,
        [],
        [],
        Context(
            flags={"parent": f"page:{TOP}", "content": "# New", "json": True}
        ),
    )
    page = await _json(out)
    assert page["object"] == "page"
    out, _io = await edit(
        notion_client,
        [],
        [page["id"]],
        Context(flags={"content": "new body", "json": True}),
    )
    assert (await _json(out))["object"] == "page_markdown"


@pytest.mark.asyncio
async def test_whoami_prints_json_when_asked(notion_client):
    out, _io = await whoami(
        notion_client, [], [], Context(flags={"json": True})
    )
    assert (await _json(out))["id"] == BOT


def test_whoami_row_of_a_person_leaves_the_owner_empty():
    person = {
        "id": "U1",
        "name": "Ada",
        "type": "person",
        "person": {"email": "ada@x.com"},
    }
    assert whoami_row(person).decode() == (
        "U1\tAda\tperson\tada@x.com\t\t\t\t\t\n"
    )


@pytest.mark.asyncio
async def test_files_list_prints_rows_or_json(notion_workspace, notion_client):
    upload = await notion_workspace.run.call(
        "POST", "/v1/file_uploads", json={"filename": "a.txt"}
    )
    out, _io = await files_list(notion_client, [], [], Context())
    assert (await _text(out)).split("\t")[0] == upload["id"]
    out, _io = await files_list(
        notion_client, [], [], Context(flags={"json": True})
    )
    assert [row["id"] for row in await _json(out)] == [upload["id"]]


@pytest.mark.asyncio
async def test_notion_transport_applies_the_line_version():
    flags = {"notion_version": "2099-01-01"}
    async with NotionClient(NOTION.config) as client:
        pinned = notion_transport(client, Context(flags=flags))
        assert pinned.pool is client.pool
        assert notion_transport(client, Context()) is client.transport
        same = Context(flags={"notion_version": API_VERSION})
        assert notion_transport(client, same) is client.transport
        with aioresponses() as http:
            url = f"{client.config.base_url}/users/me"
            http.get(url, payload={}, repeat=True)
            await api(client, [], ["v1/users/me"], Context(flags=flags))
            await api(client, [], ["v1/users/me"], Context())
            requests = next(iter(http.requests.values()))
            assert [
                r.kwargs["headers"]["Notion-Version"] for r in requests
            ] == [
                "2099-01-01",
                API_VERSION,
            ]


@pytest.mark.asyncio
async def test_auth_token_refuses_and_never_prints_the_key():
    out, io = await token(NOTION, [], [], Context())
    assert out is None
    assert io.exit_code == 1
    assert io.stderr == (
        b"error: The authentication token stays in Mirage configuration "
        b"and is never printed.\n"
        b"  hint: ntn commands use it directly.\n"
    )


@pytest.mark.asyncio
async def test_whoami_renders_the_row(notion_client):
    # The unit world's bot is owned by its workspace, which the owner
    # columns repeat.
    out, _io = await whoami(notion_client, [], [], Context())
    assert await _text(out) == (
        f"{BOT}\tmirage-unit\tbot\t\t{WORKSPACE}\tunit\t{WORKSPACE}\tunit"
        "\tworkspace\n"
    )


def test_whoami_row_names_the_owning_user():
    # The last column is the owner's own kind, so a user owner reports
    # "person" rather than the "user" discriminator on the envelope.
    assert whoami_row(USER_OWNED).decode() == (
        "ID\tNAME\tbot\te@x.com\tWSID\tWSNAME\tOWNERID\tOWNERNAME\tperson\n"
    )


@pytest.mark.asyncio
async def test_api_infers_method_and_strips_the_version_prefix(
    notion_workspace, notion_client
):
    await api(notion_client, [], ["v1/users/me"], Context())
    await api(notion_client, [], ["v1/search", "query=Roadmap"], Context())
    await api(
        notion_client,
        [],
        [f"v1/blocks/{TOP}/children", "page_size==1"],
        Context(),
    )
    assert await notion_workspace.run.requests() == [
        "GET /v1/users/me",
        "POST /v1/search",
        f"GET /v1/blocks/{TOP}/children",
    ]
    assert await notion_workspace.run.bodies("GET", USERS_ME) == [None]
    assert await notion_workspace.run.bodies("POST", SEARCH) == [
        {"query": "Roadmap"}
    ]
    assert await notion_workspace.run.params("GET", CHILDREN) == [
        {"page_size": "1"}
    ]


@pytest.mark.asyncio
async def test_api_builds_nested_bodies(notion_workspace, notion_client):
    await api(
        notion_client,
        [],
        ["v1/pages", f"parent[page_id]={TOP}", "archived:=true"],
        Context(),
    )
    assert await notion_workspace.run.bodies("POST", PAGES) == [
        {"parent": {"page_id": TOP}, "archived": True}
    ]


@pytest.mark.asyncio
async def test_api_prints_compact_sorted_json(notion_workspace, notion_client):
    await notion_workspace.run.answer_next(
        "GET", USERS_ME, 200, {"b": 1, "a": {"d": 2, "c": 3}}
    )
    out, _io = await api(notion_client, [], ["v1/users/me"], Context())
    assert await _text(out) == '{"a":{"c":3,"d":2},"b":1}\n'
