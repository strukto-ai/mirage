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

// A row of each table, as the engine's `select` reads it (schema.sql).

export interface NotionMeta {
  tenant: string
  workspaceName: string
  workspaceId: string
  botId: string
  botName: string
  maxUploadSize: number
  urlBase: string
  createdTime: string
  lastEditedTime: string
  createdBy: string
  lastEditedBy: string
}

export interface NotionPage {
  tenant: string
  id: string
  parentType: string
  parentId: string | null
  titleText: string
  propertiesJson: string
  iconJson: string | null
  coverJson: string | null
  inTrash: boolean
  createdTime: string
  lastEditedTime: string
  createdBy: string
  lastEditedBy: string
  url: string
  position: number
}

export interface NotionDatabase {
  tenant: string
  id: string
  parentType: string
  parentId: string | null
  titleText: string
  titleJson: string
  descriptionJson: string | null
  propertiesJson: string
  isInline: boolean
  inTrash: boolean
  createdTime: string
  lastEditedTime: string
  createdBy: string
  lastEditedBy: string
  url: string
  position: number
}

export interface NotionBlock {
  tenant: string
  id: string
  parentId: string
  position: number
  type: string
  payloadJson: string
  hasChildren: boolean
  inTrash: boolean
  createdTime: string
  lastEditedTime: string
  createdBy: string
  lastEditedBy: string
}

export interface NotionUser {
  tenant: string
  id: string
  name: string
  avatarUrl: string | null
  type: string
  detailJson: string
  seq: number
}

export interface NotionFileUpload {
  tenant: string
  id: string
  seq: number
  mode: string
  status: string
  filename: string
  contentType: string | null
  contentLength: number | null
  numberOfParts: number | null
  partsJson: string
  createdTime: string
  expiryTime: string
}

export interface NotionComment {
  tenant: string
  id: string
  parentType: string
  parentId: string
  discussionId: string
  richTextJson: string
  createdTime: string
  lastEditedTime: string
  createdBy: string
  position: number
}
