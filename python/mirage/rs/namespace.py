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

from typing import TypeAlias

from mirage._rs import Namespace
from mirage._rs import glob_prefix_match as _glob_prefix_match

NodeRow: TypeAlias = tuple[
    str | None,
    float | None,
    int | None,
    int | str | None,
    int | str | None,
    str | None,
    float | None,
    list[tuple[str, bytes]],
]
Changed: TypeAlias = tuple[bool, NodeRow | None]

__all__ = ["Changed", "Namespace", "NodeRow", "glob_prefix_match"]


def glob_prefix_match(path: str, pattern: str) -> bool:
    """Whether the glob ``pattern`` matches ``path`` or one of its
    ancestors, segment by segment.

    Args:
        path (str): absolute virtual path.
        pattern (str): absolute glob pattern.
    """
    return _glob_prefix_match(path, pattern)
