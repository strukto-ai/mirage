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
from unittest.mock import Mock

import pytest

from mirage.accessor.notion import NotionAccessor
from mirage.core.notion.fs import read as notion_read
from mirage.core.notion.normalize import normalize_database
from mirage.core.render.json import json_bytes
from mirage.types import ContentType, FileStat, FileType, PathSpec
from mirage.vfs.notion import NotionVFS
from tests.fixtures.mounted import Mounted
from tests.fixtures.notion_workspace import (
    CHILD,
    CHILDREN,
    DATA_SOURCE,
    DB,
    DB_DIR,
    OTHER_DB,
    OTHER_ROW,
    PAGE,
    QUERY,
    ROW,
    ROW_DIR,
    SOURCE,
    SOURCE_DIR,
)


async def readdir(accessor: NotionAccessor, path: PathSpec, *_) -> list[str]:
    return await Mounted(NotionVFS, accessor).readdir(path)


async def stat(accessor: NotionAccessor, path: PathSpec, *_) -> FileStat:
    return await Mounted(NotionVFS, accessor).stat(path)


async def read(accessor: NotionAccessor, path: PathSpec, *_) -> bytes:
    return await Mounted(NotionVFS, accessor).read(path)


@pytest.mark.asyncio
async def test_readdir_root_includes_pages_and_databases(notion_accessor):
    entries = await readdir(notion_accessor, PathSpec.from_str_path("/"))
    assert entries == ["/pages", "/databases"]


@pytest.mark.asyncio
async def test_readdir_databases_lists_database_directories(notion_accessor):
    # Search answers with data sources since 2025-09-03, so the set of
    # databases is their distinct parents, each retrieved for its title.
    entries = await readdir(
        notion_accessor, PathSpec.from_str_path("/databases")
    )
    assert entries == [DB_DIR, f"/databases/Other__{OTHER_DB}"]


@pytest.mark.asyncio
async def test_readdir_database_dir_lists_its_data_sources(notion_accessor):
    entries = await readdir(notion_accessor, PathSpec.from_str_path(DB_DIR))
    assert entries == [f"{DB_DIR}/database.json", SOURCE_DIR]


@pytest.mark.asyncio
async def test_readdir_database_dir_sizes_database_json_from_the_database(
    notion_workspace, notion_accessor
):
    mounted = Mounted(NotionVFS, notion_accessor)
    await mounted.readdir("/databases")
    await mounted.readdir(DB_DIR)
    database = await notion_workspace.get("databases", DB)
    expected = json_bytes(normalize_database(database))
    result = await mounted.stat(f"{DB_DIR}/database.json")
    assert result.size == len(expected)


@pytest.mark.asyncio
async def test_readdir_data_source_lists_the_schema_and_rows_jsonl(
    notion_workspace, notion_accessor
):
    entries = await readdir(
        notion_accessor, PathSpec.from_str_path(SOURCE_DIR)
    )
    assert entries == [
        f"{SOURCE_DIR}/data_source.json",
        f"{SOURCE_DIR}/rows.jsonl",
    ]
    assert await notion_workspace.count(DATA_SOURCE) == 1


@pytest.mark.asyncio
async def test_read_database_json_is_a_container_without_a_schema(
    notion_accessor,
):
    data = await read(
        notion_accessor, PathSpec.from_str_path(f"{DB_DIR}/database.json")
    )
    decoded = json.loads(data)
    assert decoded["database_id"] == DB
    assert decoded["title"] == "Tasks"
    assert decoded["data_sources"] == [{"id": SOURCE, "name": "Tasks"}]
    # The schema moved to the data source at 2025-09-03 and must not be
    # synthesized back onto the container.
    assert "properties" not in decoded
    assert "rows" not in decoded
    assert "row_count" not in decoded


@pytest.mark.asyncio
async def test_read_data_source_json_carries_the_schema(
    notion_workspace, notion_accessor
):
    data = await read(
        notion_accessor,
        PathSpec.from_str_path(f"{SOURCE_DIR}/data_source.json"),
    )
    decoded = json.loads(data)
    assert decoded["data_source_id"] == SOURCE
    assert decoded["database_id"] == DB
    source = await notion_workspace.get("data_sources", SOURCE)
    assert decoded["properties"] == source["properties"]


@pytest.mark.asyncio
async def test_readdir_database_row_lists_page_json_and_child_pages(
    notion_accessor,
):
    entries = await readdir(notion_accessor, PathSpec.from_str_path(ROW_DIR))
    assert entries == [f"{ROW_DIR}/page.json", f"{ROW_DIR}/Child__{CHILD}"]


@pytest.mark.asyncio
async def test_stat_database_dir_resolves_through_the_listing(
    notion_accessor,
):
    result = await stat(notion_accessor, PathSpec.from_str_path(DB_DIR))
    assert result.name == f"Tasks__{DB}"
    assert result.type == FileType.DIRECTORY
    assert result.modified == "2026-01-02T00:00:00.000Z"
    assert result.extra == {"database_id": DB}


@pytest.mark.asyncio
async def test_stat_data_source_dir(notion_accessor):
    result = await stat(notion_accessor, PathSpec.from_str_path(SOURCE_DIR))
    assert result.name == f"Tasks__{SOURCE}"
    assert result.type == FileType.DIRECTORY
    assert result.extra == {"data_source_id": SOURCE}


@pytest.mark.asyncio
async def test_read_rows_jsonl_is_one_line_per_row(
    notion_workspace, notion_accessor
):
    data = await read(
        notion_accessor, PathSpec.from_str_path(f"{SOURCE_DIR}/rows.jsonl")
    )
    lines = data.decode().split("\n")
    assert len(lines) == 2
    assert lines[1] == ""
    decoded = json.loads(lines[0])
    assert list(decoded) == [
        "page_id",
        "title",
        "path",
        "url",
        "created_time",
        "last_edited_time",
        "parent_type",
        "parent_id",
        "archived",
        "created_by",
        "last_edited_by",
        "properties",
    ]
    assert decoded["path"] == f"Row-A__{ROW}/page.json"
    assert decoded["parent_id"] == SOURCE
    row = await notion_workspace.get("pages", ROW)
    assert decoded["properties"] == row["properties"]
    assert await notion_workspace.paths(QUERY, "POST") == [
        f"/v1/data_sources/{SOURCE}/query"
    ]


async def _results(rows):
    yield rows


# A data source's query answers its rows, which are pages; this answers it
# with a page and an object of another kind, the second left out.
@pytest.mark.asyncio
async def test_read_rows_jsonl_leaves_out_what_is_not_a_page(
    notion_workspace, notion_accessor
):
    row = await notion_workspace.get("pages", ROW)
    await notion_workspace.run.answer_next(
        "POST",
        QUERY,
        200,
        {
            "object": "list",
            "results": [row, {"object": "database", "id": "x"}],
            "has_more": False,
            "next_cursor": None,
        },
    )
    data = await read(
        notion_accessor, PathSpec.from_str_path(f"{SOURCE_DIR}/rows.jsonl")
    )
    assert [json.loads(line)["page_id"] for line in data.splitlines()] == [ROW]
    assert await notion_workspace.paths(QUERY, "POST") == [
        f"/v1/data_sources/{SOURCE}/query"
    ]


@pytest.mark.asyncio
async def test_read_rows_jsonl_of_no_rows_is_empty(
    notion_workspace, notion_accessor
):
    await notion_workspace.trash(ROW)
    data = await read(
        notion_accessor, PathSpec.from_str_path(f"{SOURCE_DIR}/rows.jsonl")
    )
    assert data == b""


@pytest.mark.asyncio
async def test_stat_database_row_dir(notion_workspace, notion_accessor):
    result = await stat(notion_accessor, PathSpec.from_str_path(ROW_DIR))
    assert result.name == f"Row-A__{ROW}"
    assert result.type == FileType.DIRECTORY
    assert result.modified == "2026-01-02T00:00:00.000Z"
    assert result.extra == {"page_id": ROW}
    assert await notion_workspace.count(PAGE) == 1


# A row of another data source under this one's name, the row under another
# title, and the row in the trash.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "segment,trashed",
    [
        (f"Row-A__{OTHER_ROW}", False),
        (f"Row-B__{ROW}", False),
        (f"Row-A__{ROW}", True),
    ],
)
async def test_stat_database_row_dir_that_is_not_this_row(
    notion_workspace, notion_accessor, segment, trashed
):
    if trashed:
        await notion_workspace.trash(ROW)
    with pytest.raises(FileNotFoundError):
        await stat(
            notion_accessor,
            PathSpec.from_str_path(f"{SOURCE_DIR}/{segment}"),
        )


@pytest.mark.asyncio
async def test_stat_database_row_dir_notion_does_not_know(notion_accessor):
    unknown = "a0000000-0000-4000-8000-00000000dead"
    with pytest.raises(FileNotFoundError):
        await stat(
            notion_accessor,
            PathSpec.from_str_path(f"{SOURCE_DIR}/Row-A__{unknown}"),
        )


@pytest.mark.asyncio
async def test_stat_rows_jsonl_through_the_data_source_listing(
    notion_accessor,
):
    result = await stat(
        notion_accessor,
        PathSpec.from_str_path(f"{SOURCE_DIR}/rows.jsonl"),
    )
    assert result.type == FileType.FILE
    assert result.content == ContentType.TEXT
    assert result.size is None
    assert result.extra == {"data_source_id": SOURCE}


@pytest.mark.asyncio
async def test_stat_row_page_json_without_fetching_blocks(
    notion_workspace, notion_accessor
):
    result = await stat(
        notion_accessor, PathSpec.from_str_path(f"{ROW_DIR}/page.json")
    )
    assert result.type == FileType.FILE
    assert result.content == ContentType.JSON
    # The row's own listing, which names page.json; none of its blocks.
    assert await notion_workspace.paths(CHILDREN) == [
        f"/v1/blocks/{ROW}/children"
    ]


# How rows.jsonl spells a number as Notion sent it: the fake renders its
# numbers in JavaScript, which spells 1.0 as 1, so these hand the reader
# the parsed values directly.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "number,spelling",
    [
        (100000000000000000000, "100000000000000000000"),
        (1e-5, "0.00001"),
        (1e-7, "1e-7"),
        (1.0, "1"),
        (-0.0, "0"),
    ],
)
async def test_rows_jsonl_spells_numeric_cells(
    notion_workspace, notion_accessor, monkeypatch, number, spelling
):
    row = await notion_workspace.get("pages", ROW)
    row["properties"]["Priority"]["number"] = number
    monkeypatch.setattr(
        notion_read,
        "query_data_source_pages",
        Mock(return_value=_results([row])),
    )
    data = await read(
        notion_accessor, PathSpec.from_str_path(f"{SOURCE_DIR}/rows.jsonl")
    )
    assert json.loads(data)["properties"]["Priority"]["number"] == number
    assert f'"number":{spelling}}}'.encode() in data


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "directory",
    [
        f"/databases/Wrong__{DB}",
        f"{DB_DIR}/Wrong__{SOURCE}",
        f"{DB_DIR}/Other__foreign",
    ],
)
@pytest.mark.parametrize("operation", [read, readdir, stat])
async def test_paths_must_be_listed_by_their_parent(
    notion_accessor, directory, operation
):
    suffix = "/database.json" if directory.count("/") == 2 else "/rows.jsonl"
    path = directory + suffix if operation is read else directory
    with pytest.raises(FileNotFoundError):
        await operation(notion_accessor, PathSpec.from_str_path(path))
