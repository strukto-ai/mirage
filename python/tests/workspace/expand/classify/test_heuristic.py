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

from mirage.types import MountMode, PathSpec
from mirage.utils.glob_walk import mark_globs
from mirage.vfs.ram import RAMVFS
from mirage.workspace.expand.classify.heuristic import classify_word
from mirage.workspace.mount import MountRegistry


def _ram_registry() -> MountRegistry:
    registry = MountRegistry()
    vfs = RAMVFS()
    vfs._store.dirs.add("/")
    registry.mount("/ram/", vfs, MountMode.WRITE)
    return registry


# Quote removal is the expansion layer's job and it happens once, so a
# backslash reaching classification is a literal character of the name.
# GNU keeps it: a file named `a\b` is read by `cat '/data/a\b'`.
def test_classify_keeps_literal_backslash():
    result = classify_word(r"/ram/a\b", _ram_registry(), "/")
    assert isinstance(result, PathSpec)
    assert result.virtual == r"/ram/a\b"
    assert result.raw_path == r"/ram/a\b"


def test_classify_keeps_control_char():
    result = classify_word("/ram/x\ty", _ram_registry(), "/")
    assert isinstance(result, PathSpec)
    assert result.virtual == "/ram/x\ty"


def test_classify_already_unescaped_absolute():
    result = classify_word("/ram/Zecheng's Server/", _ram_registry(), "/")
    assert isinstance(result, PathSpec)
    assert result.virtual == "/ram/Zecheng's Server"


def test_classify_quoted_path():
    registry = MountRegistry()
    vfs = RAMVFS()
    vfs._store.dirs.add("/")
    registry.mount("/ram/", vfs, MountMode.WRITE)
    result = classify_word("/ram/Zecheng's Server/", registry, "/")
    assert isinstance(result, PathSpec)
    assert result.virtual == "/ram/Zecheng's Server"


def test_bare_filename_stays_text():
    registry = MountRegistry()
    registry.mount("/ram/", RAMVFS(), MountMode.WRITE)
    assert classify_word("file.txt", registry, "/ram") == "file.txt"


def test_relative_subdir_path_resolves():
    registry = MountRegistry()
    registry.mount("/ram/", RAMVFS(), MountMode.WRITE)
    result = classify_word("sub/file.txt", registry, "/ram")
    assert isinstance(result, PathSpec)
    assert result.virtual == "/ram/sub/file.txt"


def test_relative_glob_resolves_against_cwd():
    registry = MountRegistry()
    registry.mount("/ram/", RAMVFS(), MountMode.WRITE)
    result = classify_word("*.txt", registry, "/ram")
    assert isinstance(result, PathSpec)
    assert result.pattern == "*.txt"
    assert result.directory == "/ram/"


# bash expands every unquoted glob word, a bare `*` included (`echo *`
# lists the directory); a quoted one arrives without glob marks and is
# text, which is how `expr 4 '*' 3` keeps its operator.
def test_a_bare_glob_is_a_pattern_under_cwd():
    registry = MountRegistry()
    registry.mount("/ram/", RAMVFS(), MountMode.WRITE)
    result = classify_word("*", registry, "/ram")
    assert isinstance(result, PathSpec)
    assert result.pattern == "*"
    assert result.directory == "/ram/"


def test_a_glob_with_no_name_character_still_globs():
    registry = MountRegistry()
    registry.mount("/ram/", RAMVFS(), MountMode.WRITE)
    result = classify_word("*-*", registry, "/ram")
    assert isinstance(result, PathSpec)
    assert result.pattern == "*-*"


# Quoting alone decides whether a word globs. bash 5.2 expands each of
# these against the names spelled that way (`for f in *' '*.json` lists
# the files with a space, `echo x=*` a file named `x=1`, `echo .*` the
# dotfiles), so nothing beside a live glob character keeps a word text.
@pytest.mark.parametrize(
    "word",
    [
        "* *.json",
        "x=*",
        "*;*",
        "*(*",
        "{*}*",
        "*&*",
        "*<*",
        "*|*",
        ".*",
        ".*.json",
        ".[a-z]*",
    ],
)
def test_a_glob_beside_any_character_is_a_pattern(word):
    registry = MountRegistry()
    registry.mount("/ram/", RAMVFS(), MountMode.WRITE)
    result = classify_word(word, registry, "/ram")
    assert isinstance(result, PathSpec)
    assert result.pattern == word
    assert result.directory == "/ram/"


def test_a_glob_under_a_directory_with_a_space_is_a_pattern():
    registry = MountRegistry()
    registry.mount("/ram/", RAMVFS(), MountMode.WRITE)
    result = classify_word("sub dir/*.txt", registry, "/ram")
    assert isinstance(result, PathSpec)
    assert result.pattern == "*.txt"
    assert result.directory == "/ram/sub dir/"


# The quoted twin of the words above: `'* *.json'` reaches the classifier
# with both stars under their marks, so it holds no glob character and
# stays the text it was typed as.
@pytest.mark.parametrize("word", ["* *.json", "x=*", ".*"])
def test_a_quoted_glob_stays_text_whatever_stands_beside_it(word):
    registry = MountRegistry()
    registry.mount("/ram/", RAMVFS(), MountMode.WRITE)
    marked = mark_globs(word)
    assert classify_word(marked, registry, "/ram") == marked
