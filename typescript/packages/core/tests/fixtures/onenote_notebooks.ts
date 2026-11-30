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

import { randomUUID } from 'node:crypto'
import { OneNoteAccessor, type OneNoteConfig } from '../../src/accessor/onenote.ts'
import { KitRun } from './kit_fake.ts'

// The routes a notebook read reaches, as the fake declares them.
export const NOTEBOOKS = '/me/onenote/notebooks'
export const NOTEBOOK_ROUTE = '/me/onenote/notebooks/:notebook'
export const GROUP_ROUTE = '/me/onenote/sectionGroups/:group'
export const PAGES = '/me/onenote/sections/:section/pages'
export const CONTENT = '/me/onenote/pages/:page/content'
export const USER_NOTEBOOKS = '/users/:user/onenote/notebooks'

// The ids integ/fixtures/onenote/v1.json gives what the tests list.
export const RESEARCH = '1-notebook-research'
export const ARCHIVE = '1-group-archive'
export const STANDARDS = '1-section-standards'
export const SCRATCH = '1-section-empty'
export const CONVENTIONS = '0-std-conventions!1-01'

/**
 * One account's notebooks on the integ Microsoft Graph OneNote fake, seeded
 * with a fixture under `integ/fixtures/onenote/`. Twin of
 * python/tests/fixtures/onenote_notebooks.py.
 *
 * The fake keeps one account per access token, so each sends a token of its
 * own.
 */
export class OneNoteNotebooks {
  readonly token = randomUUID().replaceAll('-', '')
  readonly run: KitRun

  constructor(origin: string) {
    this.run = new KitRun(origin, { Authorization: `Bearer ${this.token}` })
  }

  /** Start the account afresh from `fixture` under integ/fixtures/onenote/. */
  async reset(fixture = 'v1'): Promise<void> {
    await this.run.call('POST', '/reset', { json: { tenants: [this.token], fixture } })
  }

  /** A mount config for the account, `fields` set or replaced. */
  config(fields: Partial<OneNoteConfig> = {}): OneNoteConfig {
    return { accessToken: this.token, graphBaseUrl: this.run.url, ...fields }
  }

  /** An accessor on the account. */
  accessor(fields: Partial<OneNoteConfig> = {}): OneNoteAccessor {
    return new OneNoteAccessor(this.config(fields))
  }

  /** The route of each request made since recording started, as `METHOD route`. */
  async routes(): Promise<string[]> {
    const listed = await this.run.call<{ requests: { method: string; route: string }[] }>(
      'GET',
      '/_kit/requests',
    )
    return listed.requests.map((r) => `${r.method} ${r.route}`)
  }
}
