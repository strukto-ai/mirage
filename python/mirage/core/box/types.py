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

from typing import Any, Literal, Required, TypedDict

from mirage.types import JsonValue


class BoxItem(TypedDict, total=False):
    id: Required[str]
    name: Required[str]
    type: Required[Literal["file", "folder", "web_link"]]
    size: int
    modified_at: str
    etag: str
    sha1: str
    parent: dict[str, str] | None


class BoxEvent(TypedDict, total=False):
    type: str
    event_id: str
    event_type: str
    created_at: str
    source: JsonValue


class BoxSearchItem(BoxItem, total=False):
    path_collection: dict[str, Any]


class BoxFileInfo(BoxSearchItem, total=False):
    item_status: str
