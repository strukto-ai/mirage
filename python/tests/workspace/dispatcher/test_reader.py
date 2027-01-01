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

from mirage.types import MountMode, Visibility
from mirage.utils.hidden import classify_paths
from mirage.vfs.disk import DiskVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.files import reader_of
from tests.fixtures.readers import readers


def test_hides_under_names_a_subtree_holding_a_hidden_entry():
    vis = Visibility(paths=classify_paths(["/repo/secret.txt"]))
    reader = readers(visibility=vis)("agent")
    assert reader.hides_under("/repo")
    assert reader.hides_under("/repo/secret.txt")
    assert not reader.hides_under("/other")
    assert not reader.visible("/repo/secret.txt")
    assert reader.visible("/repo/ok.txt")


def test_hides_under_is_false_without_hides():
    assert not readers()("agent").hides_under("/repo")


class Links:
    """A link table holding one link."""

    def __init__(self, link: str, target: str) -> None:
        self.table = {link: target}

    def symlink_targets(self) -> dict[str, str]:
        return self.table


def test_hides_under_counts_a_link_that_can_lead_into_a_hide():
    vis = Visibility(paths=classify_paths(["/outside/private"]))
    links = Links("/repo/link", "/outside/private")
    reader = readers(links=links, visibility=vis)("agent")  # type: ignore[arg-type]
    assert reader.hides_under("/repo")
    assert reader.hides_under("/repo/link/secret.txt")
    assert not reader.hides_under("/elsewhere")


@pytest.mark.asyncio
async def test_a_path_lands_where_every_link_on_it_leads():
    ws = Workspace({"/a/": RAMVFS(), "/b/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("mkdir -p /b/d/e; ln -s /b/d /a/l; ln -s loop /a/loop")
    landing = reader_of(ws.vfs).mounts(False).landing
    assert landing is not None
    assert [landing(p) for p in ("/a/l/e/f", "/a/l", "/a/x", "/a/loop/y")] == [
        "/b/d/e/f",
        "/b/d",
        "/a/x",
        "/a/loop/y",
    ]
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("root", [False, True])
async def test_a_folder_is_named_alike_in_a_mount_above_it_and_in_its_own(
    tmp_path, root
):
    parent = tmp_path.resolve()
    alone = parent / "repo" / ".git"
    alone.mkdir(parents=True)
    above = DiskVFS("/") if root else DiskVFS(parent)
    ws = Workspace({"/above/": above, "/alias/": DiskVFS(alone)})
    reader = reader_of(ws.vfs)
    there = f"/above{alone if root else '/repo/.git'}"
    keys = [reader.storage_key(p) for p in (there, "/alias", "/alias/")]
    assert set(keys) == {f"disk:{alone}"}
    refs = reader.storage_key(f"{there}/refs")
    assert reader.storage_key("/alias/refs") == refs
    await ws.close()


@pytest.mark.asyncio
async def test_a_link_is_found_below_the_links_that_lead_to_it():
    # As lstat reaches it: the table keys a link by its resolved folder.
    ws = Workspace({"/a/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("mkdir -p /a/d/e; ln -s /a/d /a/l; ln -s gone /a/d/e/lost")
    await ws.shell("echo hi > /a/d/f; ln -s loop /a/loop")
    reader = reader_of(ws.vfs)
    for path in ("/a/d/e/lost", "/a/l/e/lost", "/a/l", "/a/loop"):
        row = reader.link_stat_at(path)
        assert row is not None and row.name == path.rsplit("/", 1)[-1]
    for path in ("/a/l/f", "/a/l/e", "/a/loop/x"):
        assert reader.link_stat_at(path) is None
    r = await ws.shell("cd /a; find -L l -xtype l")
    assert await r.stdout_str() == "l/e/lost\n"
    await ws.close()
