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

import type {
  Entry,
  EntryInput,
  EntryKind,
  Policy,
  RevealedEntry,
  Template,
  TemplateInput,
} from './types.ts'

/**
 * One scope's saved configs: entries (including connections), policies
 * and templates. Every backend answers the same way: lists sort by name, an
 * entry's sealed values leave only through `revealEntry` and deleting an
 * entry wipes them. A missing name raises `ResourceError('not_found')`.
 */
export interface ResourceStore {
  readonly scope: string

  listEntries(kind: EntryKind): Promise<Entry[]>
  getEntry(kind: EntryKind, name: string): Promise<Entry>
  /** Save a new entry; a conflict when any entry kind has the name. */
  createEntry(kind: EntryKind, input: EntryInput): Promise<Entry>
  /**
   * Replace an entry, keeping omitted sealed values and removing those given as null.
   * Check any expected connection revision and rotate credentials in the same
   * critical section. Raise `not_found` for a missing entry or `conflict` for a
   * changed revision.
   */
  updateEntry(kind: EntryKind, input: EntryInput): Promise<Entry>
  /** Check the revision and wipe sealed values in one critical section. */
  deleteEntry(kind: EntryKind, name: string, expectedRevision?: string): Promise<void>
  /** Read the provider type and public URLs without opening the credential. */
  connectionTarget(name: string): Promise<Record<string, string>>
  revealEntry(kind: EntryKind, name: string): Promise<RevealedEntry>

  listPolicies(): Promise<Policy[]>
  getPolicy(name: string): Promise<Policy>
  /** Save a new policy; a conflict when one has the name. */
  createPolicy(policy: Policy): Promise<Policy>
  /** Replace a policy's source; not_found when missing. */
  updatePolicy(policy: Policy): Promise<Policy>
  deletePolicy(name: string): Promise<void>

  listTemplates(): Promise<Template[]>
  getTemplate(name: string): Promise<Template>
  /** Save a new template; a conflict when a live one has the name. */
  createTemplate(template: TemplateInput): Promise<Template>
  putTemplate(template: TemplateInput): Promise<Template>
  deleteTemplate(name: string): Promise<void>
}
