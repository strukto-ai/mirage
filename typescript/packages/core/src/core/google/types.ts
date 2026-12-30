// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

export interface DriveFile {
  id: string
  name: string
  mimeType?: string
  driveId?: string
  size?: string
  quotaBytesUsed?: string
  createdTime?: string
  modifiedTime?: string
  md5Checksum?: string
  sha1Checksum?: string
  sha256Checksum?: string
  headRevisionId?: string
  trashed?: boolean
  capabilities?: { canEdit?: boolean }
  parents?: string[]
}

export interface SharedDrive {
  id: string
  name: string
}

/** One entry of Drive's change feed. */
export interface DriveChange {
  changeType?: string
  fileId?: string
  removed?: boolean
  file?: DriveFile
}
