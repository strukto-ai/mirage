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

from dataclasses import FrozenInstanceError

import pytest
from pydantic import ValidationError

from mirage.types import (
    DEFAULT_READ_TTL,
    Aggr,
    CacheFacts,
    Ceilings,
    FileStat,
    FileType,
    Limit,
    MountMode,
    OnExceed,
    PathSpec,
    ReadPolicy,
    ReadSpec,
    parse_mount_mode,
    under_ceiling,
    word_text,
)


def test_filestat_defaults():
    fs = FileStat(type=FileType.FILE, name="foo.txt")
    assert fs.name == "foo.txt"
    assert fs.size is None
    assert fs.extra == {}


def test_filestat_immutable():
    fs = FileStat(type=FileType.FILE, name="foo.txt")
    with pytest.raises(FrozenInstanceError):
        fs.name = "bar.txt"


def test_aggr_none_inputs_is_none():
    assert Limit.aggr([None, None]) is None
    assert Limit.aggr([]) is None


def test_aggr_keeps_single_limit():
    sg = Limit(timeout_seconds=5, max_lines=100)
    out = Limit.aggr([None, sg, None])
    assert out.timeout_seconds == 5
    assert out.max_lines == 100


def test_aggr_takes_smallest_positive_timeout():
    a = Limit(timeout_seconds=10)
    b = Limit(timeout_seconds=2)
    c = Limit(timeout_seconds=None)
    out = Limit.aggr([a, b, c])
    assert out.timeout_seconds == 2


def test_aggr_nonpositive_timeout_is_unbounded():
    a = Limit(timeout_seconds=0)
    b = Limit(timeout_seconds=5)
    out = Limit.aggr([a, b])
    assert out.timeout_seconds == 5


def test_aggr_takes_smallest_caps():
    a = Limit(max_bytes=1000, max_lines=None)
    b = Limit(max_bytes=500, max_lines=50)
    out = Limit.aggr([a, b])
    assert out.max_bytes == 500
    assert out.max_lines == 50


def test_aggr_error_beats_truncate():
    a = Limit(on_exceed=OnExceed.TRUNCATE)
    b = Limit(on_exceed=OnExceed.ERROR)
    out = Limit.aggr([a, b])
    assert out.on_exceed is OnExceed.ERROR


def test_aggr_all_truncate_stays_truncate():
    a = Limit(timeout_seconds=1)
    b = Limit(timeout_seconds=2)
    out = Limit.aggr([a, b])
    assert out.on_exceed is OnExceed.TRUNCATE


def test_aggr_joins_every_exclude_pattern_once():
    a = Limit(exclude=("*.bin", "*.h5"))
    b = Limit(exclude=("*.h5", "*.npy"))
    out = Limit.aggr([a, b, Limit(max_lines=3)])
    assert out is not None
    assert out.exclude == ("*.bin", "*.h5", "*.npy")


def test_a_layer_naming_exclude_replaces_the_layers_below():
    # The most specific layer naming the field wins, as for every bound,
    # and an empty list lifts what the layers below it name.
    command = Limit(exclude=("*.npy",))
    mount = Limit(exclude=("*.bin",), walk_limit=5)
    out = Limit.layered([command, mount])
    assert out is not None
    assert (out.exclude, out.walk_limit) == (("*.npy",), 5)
    lifted = Limit.layered([Limit(exclude=()), mount])
    assert lifted is not None
    assert lifted.exclude == ()


def test_every_field_declares_an_aggr_rule():
    for name, field in Limit.model_fields.items():
        assert any(isinstance(m, Aggr) for m in field.metadata), (
            f"field {name!r} has no Aggr rule"
        )


def test_pathspec_requires_vfs_path():
    with pytest.raises(TypeError):
        PathSpec(virtual="/x.txt", directory="/")


def test_pathspec_raw_path_kept_when_given():
    p = PathSpec(
        virtual="/data/a.txt",
        directory="/data/",
        vfs_path="a.txt",
        raw_path="../a.txt",
    )
    assert p.raw_path == "../a.txt"


def test_pathspec_raw_path_defaults_to_virtual():
    p = PathSpec(virtual="/data/a.txt", directory="/data/", vfs_path="a.txt")
    assert p.raw_path == "/data/a.txt"


def test_word_text_passes_strings_through():
    assert word_text("plain") == "plain"


def test_word_text_renders_paths_as_typed():
    p = PathSpec(
        virtual="/data/a.txt",
        directory="/data/",
        vfs_path="a.txt",
        raw_path="a.txt",
    )
    assert word_text(p) == "a.txt"


def test_pathspec_dir_trims_vfs_path():
    p = PathSpec(
        virtual="/data/sub/x.txt",
        directory="/data/sub/",
        vfs_path="sub/x.txt",
        pattern="*.txt",
    )
    d = p.dir
    assert d.virtual == "/data/sub/"
    assert d.vfs_path == "sub"
    assert d.pattern == "*.txt"


def test_pathspec_dir_at_mount_root():
    p = PathSpec(virtual="/data/x.txt", directory="/data/", vfs_path="x.txt")
    assert p.dir.vfs_path == ""


@pytest.mark.parametrize(
    "word,cwd,virtual,dotted,error",
    [
        ("file", "/repo", "/repo/file", None, None),
        ("../file", "/repo/sub", "/repo/file", None, None),
        (
            "hidden/../file",
            "/repo",
            "/repo/file",
            "/repo/hidden/../file",
            None,
        ),
        ("dir/", "/repo", "/repo/dir", "/repo/dir/", None),
        ("", "/repo", "/repo", None, "ENOENT"),
        (
            "file",
            PathSpec.from_str_path("/hidden/../repo", cwd="/"),
            "/repo/file",
            "/hidden/../repo/file",
            None,
        ),
        (
            "/other",
            PathSpec.from_str_path("/hidden/../repo", cwd="/"),
            "/other",
            None,
            None,
        ),
        (
            "file",
            PathSpec.from_str_path("", cwd="/repo"),
            "/repo/file",
            None,
            "ENOENT",
        ),
        (
            "/other",
            PathSpec.from_str_path("", cwd="/repo"),
            "/other",
            None,
            None,
        ),
    ],
)
def test_pathspec_from_str_path_resolves_user_spelling(
    word, cwd, virtual, dotted, error
):
    path = PathSpec.from_str_path(word, cwd=cwd)
    assert (path.virtual, path.raw_path, path.dotted, path.walk_error) == (
        virtual,
        word,
        dotted,
        error,
    )
    assert PathSpec.from_str_path(path, cwd="/elsewhere") is path
    keyed = PathSpec.from_str_path(word, "backend/key", cwd=cwd)
    assert keyed.vfs_path == "backend/key"
    assert (keyed.raw_path, keyed.dotted, keyed.walk_error) == (
        word,
        dotted,
        error,
    )
    assert PathSpec.from_str_path(path, "backend/key") == keyed


def test_pathspec_from_str_path_defaults_to_root_mounted():
    p = PathSpec.from_str_path("/a/b/c.txt")
    assert p.vfs_path == "a/b/c.txt"
    assert p.directory == "/a/b/"


def test_pathspec_from_str_path_explicit_vfs_path():
    p = PathSpec.from_str_path("/mnt/s3/data/x.json", "data/x.json")
    assert p.vfs_path == "data/x.json"


def test_parse_mount_mode_words_and_aliases():
    assert parse_mount_mode("read") == MountMode.READ
    assert parse_mount_mode("r") == MountMode.READ
    assert parse_mount_mode("rw") == MountMode.WRITE
    assert parse_mount_mode("rwx") == MountMode.EXEC
    assert parse_mount_mode(MountMode.EXEC) == MountMode.EXEC


def test_parse_mount_mode_rejects_bit_style_forms():
    for bad in ("w", "x", "wx", "rx", "admin"):
        with pytest.raises(ValueError):
            parse_mount_mode(bad)


def test_read_policy_values():
    assert ReadPolicy.FRESH == "fresh"
    assert ReadPolicy.BOUNDED == "bounded"
    assert ReadPolicy.PINNED == "pinned"


def test_read_spec_defaults_to_bounded_at_the_index_ttl():
    spec = ReadSpec()
    assert spec.policy is ReadPolicy.BOUNDED
    assert spec.ttl == DEFAULT_READ_TTL == 600


def test_read_spec_carries_a_bound_under_fresh_too():
    # Every entry is self-describing, so two workspaces sharing one cache
    # under different policies cannot write entries the other cannot date.
    assert ReadSpec(policy=ReadPolicy.FRESH).ttl == DEFAULT_READ_TTL


def test_read_spec_is_frozen():
    with pytest.raises(FrozenInstanceError):
        ReadSpec().policy = ReadPolicy.FRESH


def test_cache_facts_is_frozen():
    facts = CacheFacts(cacheable=True, ttl=30)
    assert (facts.cacheable, facts.ttl) == (True, 30)
    with pytest.raises(FrozenInstanceError):
        facts.ttl = 1


@pytest.mark.parametrize(
    "base, parts, virtual, dotted, error",
    [
        (
            "/hidden/../repo",
            (".git", "HEAD"),
            "/repo/.git/HEAD",
            "/hidden/../repo/.git/HEAD",
            None,
        ),
        (
            "/hidden/../repo",
            ("unused", "/other", "file"),
            "/other/file",
            None,
            None,
        ),
        ("/repo", (), "/repo", None, None),
        ("/repo", ("",), "/repo", None, None),
        ("", ("file",), "/file", None, "ENOENT"),
        ("", ("/other",), "/other", None, None),
    ],
)
def test_derived_paths_preserve_or_reset_the_base_walk(
    base, parts, virtual, dotted, error
):
    child = PathSpec.from_str_path(base, cwd="/").join(*parts)
    assert (child.virtual, child.dotted, child.walk_error) == (
        virtual,
        dotted,
        error,
    )
    assert PathSpec.from_str_path(child, cwd="/elsewhere") is child


def test_parent_retains_spelled_ancestors():
    child = PathSpec.from_str_path("/hidden/../repo", cwd="/").join(
        ".git", "HEAD"
    )
    assert child.parent.dotted == "/hidden/../repo/.git"


def test_under_ceiling_holds_a_bound_and_a_lifted_one_to_the_ceiling():
    assert under_ceiling(64, 32) == 32
    assert under_ceiling(16, 32) == 16
    assert under_ceiling(None, 32) == 32
    assert under_ceiling(None, None) is None
    assert under_ceiling(600.0, None) == 600.0


def test_ceilings_refuse_a_bound_that_is_not_above_zero():
    with pytest.raises(ValidationError):
        Ceilings(max_processes=0)
    with pytest.raises(ValidationError):
        Ceilings(max_line_seconds=float("inf"))
