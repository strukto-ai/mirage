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

from itertools import product

from mirage.types import AllOf, AnyOf, Leaf, Requirement

_MAX_LEAVES = 64


def _size(node: Requirement) -> tuple[int, int]:
    """Count groups and leaf occurrences before expanding products."""
    if not isinstance(node, (AllOf, AnyOf)):
        return 1, 1
    groups, leaves = (1, 0) if isinstance(node, AllOf) else (0, 0)
    for part in node.parts:
        n, count = _size(part)
        if isinstance(node, AllOf):
            leaves = leaves * n + groups * count
            groups *= n
        else:
            groups += n
            leaves += count
        if leaves > _MAX_LEAVES:
            break
    return groups, leaves


def _weaken(node: Requirement) -> Requirement:
    """Drop the last factor of the first conjunction. Keep every alternative."""
    if isinstance(node, AllOf):
        return (
            node.parts[0] if len(node.parts) == 2 else AllOf(node.parts[:-1])
        )
    if isinstance(node, AnyOf):
        for i, part in enumerate(node.parts):
            weaker = _weaken(part)
            if weaker is not part:
                return AnyOf((*node.parts[:i], weaker, *node.parts[i + 1 :]))
    return node


def _groups(node: Requirement) -> tuple[tuple[Leaf, ...], ...]:
    if isinstance(node, AnyOf):
        return tuple(group for part in node.parts for group in _groups(part))
    if isinstance(node, AllOf):
        return tuple(
            tuple(leaf for group in combination for leaf in group)
            for combination in product(*map(_groups, node.parts))
        )
    return ((node,),)


def literal_groups(
    requires: Requirement | None,
) -> tuple[tuple[Leaf, ...], ...] | None:
    """Keep a file if it contains every leaf in at least one group.

    None permits every file. Large products may omit factors to keep
    the result within 64 leaf occurrences.
    """
    if requires is None:
        return None
    while _size(requires)[1] > _MAX_LEAVES:
        weaker = _weaken(requires)
        if weaker is requires:
            return None
        requires = weaker
    return _groups(requires)
