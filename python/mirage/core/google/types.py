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

from typing import Required, TypedDict


class DriveFile(TypedDict, total=False):
    id: Required[str]
    name: str
    mimeType: str
    driveId: str
    size: str
    quotaBytesUsed: str
    createdTime: str
    modifiedTime: str
    md5Checksum: str
    sha1Checksum: str
    sha256Checksum: str
    headRevisionId: str
    trashed: bool
    capabilities: dict[str, bool]
    parents: list[str]


class SharedDrive(TypedDict):
    id: str
    name: str


class DriveChange(TypedDict, total=False):
    changeType: str
    fileId: str
    removed: bool
    file: DriveFile
