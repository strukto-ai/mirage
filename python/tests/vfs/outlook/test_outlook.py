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

from mirage.accessor.outlook import OutlookConfig
from mirage.types import VFSName
from mirage.vfs.outlook.outlook import VFS_MD, OutlookVFS
from mirage.vfs.registry import build_vfs


def test_the_mount_is_registered_by_name():
    vfs = build_vfs("outlook", {"access_token": "t", "user_id": "ann"})
    assert isinstance(vfs, OutlookVFS)
    assert vfs.name == VFSName.OUTLOOK
    assert vfs.accessor.config.user_id == "ann"


def test_a_listing_keeps_text_only_under_a_walk_limit():
    vfs = OutlookVFS(OutlookConfig(access_token="t"))
    vfs.walk_limit = 100
    assert vfs.accessor.capped() is True
    vfs.walk_limit = -1
    assert vfs.accessor.capped() is False


def test_attachment_sizes_are_not_known_before_a_read():
    vfs = OutlookVFS(OutlookConfig(access_token="t"))
    assert vfs.sizes_always_known is False
    assert vfs.caches_reads is True


def test_vfs_md_names_the_layout_and_the_graph_fields():
    rendered = VFS_MD.replace("{prefix}", "/outlook")
    assert "<subject>__<message-id>.outlook.json" in rendered
    assert ".from.emailAddress" in rendered
    assert "read-only" in rendered
