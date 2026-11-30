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

from dataclasses import dataclass

from mirage.cache.types import Measured
from mirage.types import PathSpec, Visibility


@dataclass(slots=True)
class StagedFile:
    """One file a unit holds: what it lands with once the unit ends, and
    the version its write was based on.

    A file the unit only appended to holds just the bytes it added, which
    land as an append: what the store has by then stays in front of them,
    as two appends to one file both keep their lines. Any other write
    holds the whole content.

    Args:
        path (PathSpec): the file, as the dispatcher addressed it.
        prefix (str): the prefix of the mount it lands on.
        data (bytes): its whole content, or what an append adds.
        base (Measured | None): the version the session had seen of it
            when the unit first held it: ABSENT where it saw no file,
            None where it never looked or only appended, so the landing
            is checked against nothing.
        vis (Visibility | None): the session's view when it was written.
        appended (bool): ``data`` is what the unit appended, not the
            whole file.
    """

    path: PathSpec
    prefix: str
    data: bytes
    base: Measured | None
    vis: Visibility | None = None
    appended: bool = False
