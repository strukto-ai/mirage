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

from mirage.accessor.onenote import OneNoteAccessor
from mirage.core.hierarchy.fs.read import make_read
from mirage.core.hierarchy.scope import ScopeMatch
from mirage.core.onenote.pages import page_content
from mirage.core.onenote.scope import detect_scope
from mirage.errors.fs import enoent
from mirage.types import FileStat, PathSpec


async def _read_page(
    accessor: OneNoteAccessor,
    match: ScopeMatch,
    path: PathSpec,
    entry: FileStat | None,
    parent: FileStat | None,
) -> bytes:
    # The section's listing names the page, so its row is the proof the
    # page is there in that section.
    if entry is None:
        raise enoent(path.virtual)
    return await page_content(accessor, str(entry.extra["page_id"]))


read = make_read(detect_scope, readers={"page": _read_page})
