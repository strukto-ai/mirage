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
from typing import NotRequired, TypedDict


class GmailLabel(TypedDict):
    id: str
    name: NotRequired[str]
    type: NotRequired[str]


class GmailBody(TypedDict, total=False):
    data: str
    size: int
    attachmentId: str


class GmailPayload(TypedDict, total=False):
    mimeType: str
    body: GmailBody
    headers: list[dict[str, str]]
    filename: str
    parts: list["GmailPayload"]


class GmailMessageRaw(TypedDict, total=False):
    id: str
    threadId: str
    internalDate: str
    labelIds: list[str]
    snippet: str
    sizeEstimate: int
    payload: GmailPayload


class GmailMessageStub(TypedDict):
    id: str
    threadId: NotRequired[str]


@dataclass(frozen=True)
class GmailAttachment:
    """One file a message carries."""

    filename: str
    mime_type: str
    data: bytes


@dataclass(frozen=True)
class GmailExtras:
    """What a message carries beyond its body: more recipients, as
    comma-separated addresses, and files."""

    to: str = ""
    cc: str = ""
    bcc: str = ""
    attachments: tuple[GmailAttachment, ...] = ()
