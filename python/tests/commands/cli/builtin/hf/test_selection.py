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

from mirage.commands.cli.builtin.hf.selection import (
    deletions_for,
    filter_repo_paths,
    repo_files,
)
from mirage.core.hf_hub.tree_entry import parse_entry


def test_repo_files_lists_only_files_in_path_order():
    tree = {
        name: parse_entry({"type": kind, "path": name, "oid": "oid"})
        for name, kind in (("d/z", "file"), ("d", "directory"), ("a", "file"))
    }
    assert repo_files(tree) == ["a", "d/z"]


TREE_FILES = [
    ".gitattributes",
    "a.txt",
    "data/b.json",
    "data/sub/c.json",
    "sub/d.bin",
]


@pytest.mark.parametrize(
    "include,exclude,kept",
    [
        (["*.txt"], [], ["a.txt"]),
        (["data/*.json"], [], ["data/b.json", "data/sub/c.json"]),
        (["data/"], [], ["data/b.json", "data/sub/c.json"]),
        (["**"], ["*.json"], [".gitattributes", "a.txt", "sub/d.bin"]),
        (
            [],
            ["sub/"],
            [".gitattributes", "a.txt", "data/b.json", "data/sub/c.json"],
        ),
    ],
)
def test_filter_repo_paths_is_upstreams_glob_rule(include, exclude, kept):
    assert filter_repo_paths(TREE_FILES, include, exclude) == kept


@pytest.mark.parametrize(
    "patterns,base,doomed",
    [
        (["**"], "", ["a.txt", "data/b.json", "data/sub/c.json", "sub/d.bin"]),
        (["*.json"], "", ["data/b.json", "data/sub/c.json"]),
        (["sub/"], "", ["sub/d.bin"]),
        (["*.json"], "data", ["data/b.json", "data/sub/c.json"]),
        (["sub/*"], "data", ["data/sub/c.json"]),
        (["nothing*"], "", []),
        ([], "", []),
    ],
)
def test_deletions_for_matches_the_listing(patterns, base, doomed):
    assert deletions_for(TREE_FILES, patterns, base) == doomed
