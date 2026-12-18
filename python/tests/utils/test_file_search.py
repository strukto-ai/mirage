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

from mirage import (
    AllOf,
    AnyOf,
    FileSearchQuery,
    FoldedSubstring,
    SearchMode,
    SearchSyntax,
    Substring,
)


def test_literal_groups_preserve_alternatives_and_comparisons() -> None:
    a, b, c = Substring("needle"), FoldedSubstring("filler"), Substring("zzz")
    assert FileSearchQuery(None).literal_groups() is None
    assert FileSearchQuery(a).literal_groups() == ((a,),)
    assert FileSearchQuery(AnyOf((a, AllOf((b, c))))).literal_groups() == (
        (a,),
        (b, c),
    )


def test_literal_groups_drop_factors_before_expanding_large_products() -> None:
    factors = tuple(
        AnyOf(tuple(Substring(f"{letter}{i}") for i in range(3)))
        for letter in "abcd"
    )
    other = Substring("another")
    tree = AnyOf((AllOf(factors), other))
    groups = FileSearchQuery(tree).literal_groups()
    assert groups == (
        *((a, b) for a in factors[0].parts for b in factors[1].parts),
        (other,),
    )
    assert len(factors) == 4


def test_literal_groups_keep_the_last_alternative_at_the_limit() -> None:
    leaves = tuple(Substring(str(i)) for i in range(64))
    assert FileSearchQuery(AnyOf(leaves)).literal_groups() == tuple(
        (leaf,) for leaf in leaves
    )
    assert (
        FileSearchQuery(AnyOf((*leaves, Substring("last")))).literal_groups()
        is None
    )


def test_originals_require_complete_matching_rules() -> None:
    with pytest.raises(ValueError):
        FileSearchQuery(None, patterns=("x",))
    with pytest.raises(ValueError):
        FileSearchQuery(
            None, patterns=(), syntax=SearchSyntax.RIPGREP, modes=()
        )
    with pytest.raises(ValueError):
        FileSearchQuery(
            None,
            patterns=("x",),
            syntax=SearchSyntax.RIPGREP,
            modes=(SearchMode.WORD, SearchMode.WORD),
        )
