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

from enum import IntEnum
from typing import Any, TypeAlias

from mirage._rs import RAMIndex

# A mount view's terms on reading its store: the prefix (None for a store
# read raw), whether the mount still owns it, the nested mounts' prefixes,
# whether the store is unverified, whether the listing gate is asked, and what
# the reader is served from (``RAMIndex.outdate``).
Terms: TypeAlias = tuple[str | None, bool, tuple[str, ...], bool, bool, int]
# The terms of a store read raw: every key owned, every live listing served.
RAW: Terms = (None, True, (), False, False, 0)

# The listing gate's answers so far: each folder, the stamp of the listing
# it was asked about, and whether that listing may serve.
Served: TypeAlias = list[tuple[str, int, bool]]
# A read's answer: a Stored, then the row, children or rows (ROW), the
# folder, version and listing stamp to ask the gate about (ASK), or nothing.
StoredRow: TypeAlias = tuple[int, Any]


class Stored(IntEnum):
    """What a store's listings answer a read with."""

    PASS = 0
    ROW = 1
    ABSENT = 2
    ASK = 3
    OVER = 4


__all__ = [
    "RAMIndex",
    "RAW",
    "Served",
    "Stored",
    "StoredRow",
    "Terms",
]
