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

from mirage.core.hierarchy.codec import DATE, Codec
from mirage.core.hierarchy.scope import Scope, Slot, make_detect_scope
from mirage.types import ContentType

OUTLOOK_JSON = Codec(suffix=".outlook.json")

# A mail folder nests child folders to any depth, so the folder is a run
# of segments; a day under it is the segment after the run.
_FOLDER = (Slot("folder", variadic=True),)
_DAY = _FOLDER + (Slot("day", DATE),)
# A subject is sanitized, which collapses every run of underscores, while
# a Graph id may hold "__" itself: the name splits on its first "__".
_ATTACHMENT_DIR = Slot("attachment_dir", id_key="message_id", id_split="first")

# One description of the tree: readdir, stat, read and search all
# classify through it. A folder's run matches any path, so it is declared
# last, and a child folder whose name reads as a date is listed with its
# id, so a date segment below a folder is always a day.
SCOPES = (
    Scope(
        kind="message",
        segments=_DAY
        + (
            Slot(
                "message",
                OUTLOOK_JSON,
                id_key="message_id",
                id_split="first",
            ),
        ),
        leaf=True,
        filetype=ContentType.JSON,
    ),
    Scope(kind="attachment_dir", segments=_DAY + (_ATTACHMENT_DIR,)),
    Scope(
        kind="attachment",
        segments=_DAY + (_ATTACHMENT_DIR, Slot("filename")),
        leaf=True,
    ),
    Scope(kind="day", segments=_DAY),
    Scope(kind="folder", segments=_FOLDER),
)

detect_scope = make_detect_scope(SCOPES)

# The message files the search answers for, one glob per folder depth up
# to three folders deep, each spelled in the VFS.md an agent reads; a
# message below a deeper folder is read as usual.
SEARCHABLE = tuple(
    "/".join(["*"] * (depth + 1)) + "/*.outlook.json" for depth in range(1, 4)
)
