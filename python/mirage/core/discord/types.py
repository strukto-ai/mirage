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

from typing import Any, NotRequired, TypedDict


class DiscordMessage(TypedDict):
    id: str
    attachments: NotRequired[list[dict[str, Any]]]
    author: NotRequired[dict[str, str]]
    content: NotRequired[str]


class DiscordChannel(TypedDict):
    id: str
    name: NotRequired[str]
    type: NotRequired[int]
    last_message_id: NotRequired[str | None]


class DiscordGuild(TypedDict):
    id: str
    name: NotRequired[str]


class DiscordMember(TypedDict):
    user: NotRequired[dict[str, str]]
    nick: NotRequired[str | None]
