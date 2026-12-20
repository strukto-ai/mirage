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

import pytest

from mirage.core.onenote.folders import NOTEBOOK, SECTION, SECTION_GROUP
from mirage.core.onenote.fs.readdir import readdir
from mirage.types import DirListing, FileStat, FileType, PathSpec
from mirage.utils.key_prefix import mount_key
from mirage.vfs.onenote import OneNoteVFS
from tests.fixtures.mounted import mounted
from tests.fixtures.onenote_notebooks import (
    ARCHIVE,
    GROUP_ROUTE,
    NOTEBOOK_ROUTE,
    NOTEBOOKS,
    PAGES,
    RESEARCH,
    STANDARDS,
    OneNoteNotebooks,
)


def spec(path: str) -> PathSpec:
    return PathSpec(
        vfs_path=mount_key(path, "/onenote"), virtual=path, directory=path
    )


def folder(kind: str, folder_id: str) -> FileStat:
    return FileStat(
        name="x",
        type=FileType.DIRECTORY,
        extra={"folder_id": folder_id, "folder_kind": kind},
    )


@pytest.mark.asyncio
async def test_the_root_lists_notebooks_and_seeds_each(
    notebooks: OneNoteNotebooks,
):
    await notebooks.run.record_requests()
    listed = await readdir(notebooks.accessor(), spec("/onenote"))
    assert isinstance(listed, DirListing)
    assert [r.name for r in listed.entries] == [
        "Research Desk",
        "Project Falcon",
        "Personal",
    ]
    assert [r.name for r in listed.seeds["Research Desk"]] == [
        "Standards",
        "Meetings",
        "Archive",
        "Meetings__1-group-meetings-old",
    ]
    assert [r.name for r in listed.seeds["Project Falcon"]] == [
        "Open Items",
        "Source Index",
        "Drafts__v2.html__1-section-drafts",
        "Scratch",
    ]
    assert listed.seeds["Personal"] == []
    assert await notebooks.routes() == [f"GET {NOTEBOOKS}"]


@pytest.mark.asyncio
async def test_a_notebook_or_group_lists_what_it_holds(
    notebooks: OneNoteNotebooks,
):
    accessor = notebooks.accessor()
    await notebooks.run.record_requests()
    research = await readdir(
        accessor, spec("/onenote/Research Desk"), folder(NOTEBOOK, RESEARCH)
    )
    archive = await readdir(
        accessor,
        spec("/onenote/Research Desk/Archive"),
        folder(SECTION_GROUP, ARCHIVE),
    )
    assert isinstance(research, list)
    assert [(r.name, r.extra["folder_kind"]) for r in research] == [
        ("Standards", SECTION),
        ("Meetings", SECTION),
        ("Archive", SECTION_GROUP),
        ("Meetings__1-group-meetings-old", SECTION_GROUP),
    ]
    assert isinstance(archive, list)
    assert [r.name for r in archive] == ["2025", "Q4"]
    assert await notebooks.routes() == [
        f"GET {NOTEBOOK_ROUTE}",
        f"GET {GROUP_ROUTE}",
    ]


@pytest.mark.asyncio
async def test_a_section_lists_its_pages_as_html_files(
    notebooks: OneNoteNotebooks,
):
    await notebooks.run.record_requests()
    listed = await readdir(
        notebooks.accessor(),
        spec("/onenote/Research Desk/Standards"),
        folder(SECTION, STANDARDS),
    )
    assert isinstance(listed, list)
    assert sorted(r.name for r in listed) == [
        "Build_Conventions__0-std-conventions!1-01.html",
        "Naming_Files__0-std-naming-files!1-03.html",
        "Naming__0-std-naming!1-02.html",
    ]
    assert {r.size for r in listed} == {None}
    assert await notebooks.routes() == [f"GET {PAGES}"]


@pytest.mark.asyncio
async def test_a_mount_walks_to_a_nested_section_from_its_seeds(
    notebooks: OneNoteNotebooks,
):
    at = mounted(OneNoteVFS, notebooks.accessor())
    await notebooks.run.record_requests()
    assert await at.readdir("/") == [
        "/Research Desk",
        "/Project Falcon",
        "/Personal",
    ]
    assert await at.readdir("/Research Desk/Archive/Q4/Close") == [
        "/Research Desk/Archive/Q4/Close/Close_checklist__0-close-q4!1-07.html"
    ]
    assert await notebooks.routes() == [
        f"GET {NOTEBOOKS}",
        f"GET {GROUP_ROUTE}",
        f"GET {GROUP_ROUTE}",
        f"GET {PAGES}",
    ]


@pytest.mark.asyncio
async def test_a_folder_no_listing_names_is_absent(
    notebooks: OneNoteNotebooks,
):
    with pytest.raises(FileNotFoundError):
        await readdir(notebooks.accessor(), spec("/onenote/Nowhere"))
