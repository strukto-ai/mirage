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

export interface BoxItem {
  type: 'file' | 'folder' | 'web_link'
  id: string
  name: string
  size?: number
  modified_at?: string
  etag?: string
  sha1?: string
  parent?: { id: string; type: 'folder' } | null
}

export interface BoxSearchItem extends Pick<BoxItem, 'type' | 'id' | 'name'> {
  path_collection?: {
    total_count: number
    entries: { type: 'folder'; id: string; name: string }[]
  }
}

/** One user event from `GET /events`; `source` is the item it is about. */
export interface BoxEvent {
  type?: string
  event_id?: string
  event_type?: string
  created_at?: string
  source?: unknown
}

/** `GET /files/{id}`: a file's live metadata, with its ancestry and status. */
export interface BoxFileInfo extends BoxItem, Pick<BoxSearchItem, 'path_collection'> {
  item_status?: string
}
