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

export interface AirtableBase {
  tenant: string
  id: string
  name: string
  permissionLevel: string
  seq: number
}

export interface AirtableTable {
  tenant: string
  id: string
  baseId: string
  name: string
  description: string | null
  primaryFieldId: string
  autoNumberNext: number
  seq: number
}

export interface AirtableField {
  tenant: string
  id: string
  tableId: string
  name: string
  type: string
  description: string | null
  options: string | null
  seq: number
}

export interface AirtableView {
  tenant: string
  id: string
  tableId: string
  name: string
  type: string
  filter: string | null
  sort: string | null
  visibleFieldIds: string | null
  seq: number
}

export interface AirtableRecord {
  tenant: string
  id: string
  tableId: string
  createdTime: string
  modifiedTime: string | null
  autoNumber: number | null
  fields: string
  seq: number
}

export interface AirtableIterator {
  tenant: string
  id: string
  tableId: string
  recordIds: string
  fieldIds: string | null
}

export interface AirtableWebhook {
  tenant: string
  id: string
  baseId: string
  spec: string
  url: string | null
  expirationTime: string
  lastCursor: number
  seq: number
}
