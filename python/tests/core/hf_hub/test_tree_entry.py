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

from mirage.core.hf_hub.tree_entry import TreeEntry, collect, parse_entry
from tests.core.hf_hub.conftest import dir_row, file_row


def test_is_dir_reads_the_hub_spelling():
    assert TreeEntry(path="d", type="directory", oid="o").is_dir is True
    assert TreeEntry(path="f", type="file", oid="o").is_dir is False


def test_defaults_leave_every_optional_fact_empty():
    entry = TreeEntry(path="f", type="file", oid="o")
    assert entry.size is None
    assert entry.last_modified == ""
    assert entry.lfs_oid == ""
    assert entry.xet_hash == ""


def test_parse_entry_keeps_the_lfs_content_size_not_the_pointer():
    """The pointer size is the trap this backend must never report.

    An LFS row carries both: `size` is the real content length and
    `lfs.pointerSize` is the 135-byte stub git actually stores. Reporting
    the stub makes wc -c and ls -l lie and risks a truncated copy.
    """
    entry = parse_entry(
        {
            "type": "file",
            "oid": "abc",
            "size": 4798702184,
            "path": "model.safetensors",
            "lfs": {
                "oid": "sha256hex",
                "size": 4798702184,
                "pointerSize": 135,
            },
            "xetHash": "xethash",
        }
    )
    assert entry.size == 4798702184
    assert entry.lfs_oid == "sha256hex"
    assert entry.xet_hash == "xethash"


def test_parse_entry_reads_the_last_commit_when_expanded():
    entry = parse_entry(
        {
            "type": "file",
            "oid": "abc",
            "size": 1,
            "path": "f",
            "lastCommit": {
                "id": "c1",
                "title": "t",
                "date": "2025-01-01T00:00:00.000Z",
            },
        }
    )
    assert entry.last_modified == "2025-01-01T00:00:00.000Z"
    assert entry.last_commit == "c1"


def test_parse_entry_leaves_mtime_empty_without_expansion():
    entry = parse_entry(file_row("f"))
    assert entry.last_modified == ""


def test_collect_strips_the_key_prefix():
    into = {}
    collect([file_row("sub/dir/a.txt")], "sub/dir/", into)
    assert list(into) == ["a.txt"]


def test_collect_drops_the_row_naming_the_prefix_itself():
    """A prefix mount's own directory is not a child of anything."""
    into = {}
    collect([dir_row("sub/dir"), file_row("sub/dir/a.txt")], "sub/dir/", into)
    assert list(into) == ["a.txt"]
