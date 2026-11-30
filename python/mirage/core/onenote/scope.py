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

from mirage.core.hierarchy.codec import Codec
from mirage.core.hierarchy.scope import Scope, Slot, make_detect_scope
from mirage.types import ContentType

PAGE_HTML = Codec(suffix=".html")

# A notebook holds sections and section groups, and a section group holds
# more of both to any depth, so the directories above a page are one run
# of segments; a page is the file below the run.
_FOLDER = (Slot("folder", variadic=True),)

# One description of the tree: readdir, stat and read all classify
# through it. A title is sanitized, which collapses every run of
# underscores, while a Graph id may hold "__" itself: a page's name
# splits on its first "__". A folder's run matches any path, so it is
# declared last, and a folder named like a page file is listed with its
# id, so a page's shape below a folder is always a page.
SCOPES = (
    Scope(
        kind="page",
        segments=_FOLDER
        + (Slot("page", PAGE_HTML, id_key="page_id", id_split="first"),),
        leaf=True,
        filetype=ContentType.TEXT,
    ),
    Scope(kind="folder", segments=_FOLDER),
)

detect_scope = make_detect_scope(SCOPES)
