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

from mirage.core.mcp.names import segments_of, uri_of


@pytest.mark.parametrize(
    "uri, segments",
    [
        (
            "items://catalog/apple.txt",
            ("resources", "items", "catalog", "apple.txt"),
        ),
        ("skill://triage/SKILL.md", ("skills", "triage", "SKILL.md")),
        ("skill://triage/refs/a.md", ("skills", "triage", "refs", "a.md")),
        ("file:///a/b c.txt", ("resources", "file", "~empty", "a", "b c.txt")),
        ("urn:x:a/b", ("resources", "urn", "~opaque", "x:a%2Fb")),
        ("foo://a/b?x=1#f", ("resources", "foo", "a", "b~suffix?x=1#f")),
        ("foo://a", ("resources", "foo", "a")),
        ("foo://a/", ("resources", "foo", "a", "~empty")),
        ("foo://h/%41/~x", ("resources", "foo", "h", "%2541", "%7Ex")),
        ("http://h:80/./..", ("resources", "http", "h:80", "%2E", "%2E%2E")),
        ("skill:///x", ("resources", "skill", "~empty", "x")),
    ],
)
def test_a_uri_takes_a_path_that_names_it_back(uri, segments):
    assert segments_of(uri) == segments
    assert uri_of(segments) == uri


def test_text_that_is_not_a_uri_takes_no_path():
    assert segments_of("not a uri") is None
    assert segments_of("/abs/path") is None


def test_a_value_name_reads_as_the_directory_it_sits_in():
    assert uri_of(("resources", "foo", "a", "~value")) == "foo://a"


@pytest.mark.parametrize(
    "segments",
    [(), ("resources",), ("resources", "foo"), ("elsewhere", "a", "b")],
)
def test_a_path_too_short_or_outside_names_no_uri(segments):
    assert uri_of(segments) is None
