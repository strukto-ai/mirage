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

from mirage.accessor.onenote import OneNoteConfig
from mirage.types import DirListing, FileStat, PathSpec, VFSName
from mirage.utils.key_prefix import mount_key
from mirage.vfs.onenote.onenote import VFS_MD, OneNoteVFS
from mirage.vfs.registry import build_vfs
from tests.fixtures.onenote_notebooks import OneNoteNotebooks


def spec(path: str) -> PathSpec:
    return PathSpec(
        vfs_path=mount_key(path, "/onenote"), virtual=path, directory=path
    )


def named(listed: list[FileStat] | DirListing, name: str) -> FileStat:
    rows = listed.entries if isinstance(listed, DirListing) else listed
    return next(row for row in rows if row.name == name)


def test_the_mount_is_registered_by_name():
    vfs = build_vfs("onenote", {"access_token": "t", "user_id": "ann"})
    assert isinstance(vfs, OneNoteVFS)
    assert vfs.name == VFSName.ONENOTE
    assert vfs.accessor.config.user_id == "ann"


def test_page_sizes_are_not_known_before_a_read():
    vfs = OneNoteVFS(OneNoteConfig(access_token="t"))
    assert vfs.sizes_always_known is False
    assert vfs.caches_reads is True


def test_the_state_keeps_the_user_and_redacts_the_token():
    state = OneNoteVFS(
        OneNoteConfig(access_token="t", user_id="ann")
    ).get_state()
    assert state["type"] == VFSName.ONENOTE
    assert state["config"]["user_id"] == "ann"
    assert state["config"]["access_token"] == "<REDACTED>"


def test_vfs_md_names_the_layout_and_the_page_html():
    rendered = VFS_MD.replace("{prefix}", "/onenote")
    assert "<title>__<page-id>.html" in rendered
    assert 'data-tag="to-do:completed"' in rendered
    assert "read-only" in rendered


@pytest.mark.asyncio
async def test_a_page_lists_stats_and_reads_by_its_listed_rows(
    onenote_origin: str,
):
    notebooks = OneNoteNotebooks(onenote_origin)
    await notebooks.reset()
    try:
        vfs = OneNoteVFS(notebooks.config())
        desk = named(await vfs.readdir(spec("/onenote")), "Research Desk")
        desk_path = "/onenote/Research Desk"
        standards = named(
            await vfs.readdir(spec(desk_path), desk), "Standards"
        )
        section = f"{desk_path}/Standards"
        page = named(
            await vfs.readdir(spec(section), standards),
            "Build_Conventions__0-std-conventions!1-01.html",
        )
        path = spec(f"{section}/{page.name}")
        assert await vfs.stat(path, page) is page
        assert b"<title>Build Conventions</title>" in await vfs.read(
            path, page
        )
    finally:
        await notebooks.run.close()
