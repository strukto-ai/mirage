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

from mirage import AllOf, AnyOf, FoldedSubstring, Substring, literal_groups


def test_literal_groups_preserve_alternatives_and_comparisons() -> None:
    a, b, c = Substring("needle"), FoldedSubstring("filler"), Substring("zzz")
    assert literal_groups(None) is None
    assert literal_groups(a) == ((a,),)
    assert literal_groups(AnyOf((a, AllOf((b, c))))) == ((a,), (b, c))


def test_literal_groups_drop_factors_before_expanding_large_products() -> None:
    factors = tuple(
        AnyOf(tuple(Substring(f"{letter}{i}") for i in range(3)))
        for letter in "abcd"
    )
    other = Substring("another")
    tree = AnyOf((AllOf(factors), other))
    groups = literal_groups(tree)
    assert groups == (
        *((a, b) for a in factors[0].parts for b in factors[1].parts),
        (other,),
    )
    assert len(factors) == 4


def test_literal_groups_keep_the_last_alternative_at_the_limit() -> None:
    leaves = tuple(Substring(str(i)) for i in range(64))
    assert literal_groups(AnyOf(leaves)) == tuple((leaf,) for leaf in leaves)
    assert literal_groups(AnyOf((*leaves, Substring("last")))) is None
