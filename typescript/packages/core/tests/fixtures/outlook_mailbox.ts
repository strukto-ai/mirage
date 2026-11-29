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
import { OutlookAccessor, type OutlookConfig } from '../../src/accessor/outlook.ts'
import { KitRun } from './kit_fake.ts'

// The routes a mailbox read reaches, as the fake declares them.
export const FOLDERS = '/me/mailFolders'
export const CHILD_FOLDERS = '/me/mailFolders/:folder/childFolders'
export const MESSAGES = '/me/mailFolders/:folder/messages'
export const MESSAGE = '/me/messages/:message'
export const ATTACHMENTS = '/me/messages/:message/attachments'
export const ATTACHMENT_VALUE = '/me/messages/:message/attachments/:attachment/$value'

// The ids integ/fixtures/outlook/v1.json gives the folders the tests list.
export const INBOX = 'AAMkFolder-Inbox=='
export const PROJECTS = 'AAMkFolder-Projects=='
export const ARCHIVE = 'AAMkFolder-Archive=='

/**
 * One mailbox on the integ Microsoft Graph mail fake, seeded with a fixture
 * under `integ/fixtures/outlook/`. Twin of
 * python/tests/fixtures/outlook_mailbox.py.
 *
 * The fake keeps one mailbox per access token, so each mailbox sends a token
 * of its own.
 */
export class OutlookMailbox {
  readonly token = randomUUID().replaceAll('-', '')
  readonly run: KitRun

  constructor(origin: string) {
    this.run = new KitRun(origin, { Authorization: `Bearer ${this.token}` })
  }

  /** Start the mailbox afresh from `fixture` under integ/fixtures/outlook/. */
  async reset(fixture = 'v1'): Promise<void> {
    await this.run.call('POST', '/reset', { json: { tenants: [this.token], fixture } })
  }

  /** A mount config for the mailbox, `fields` set or replaced. */
  config(fields: Partial<OutlookConfig> = {}): OutlookConfig {
    return { accessToken: this.token, graphBaseUrl: this.run.url, ...fields }
  }

  /** An accessor on the mailbox; `capped` listings keep each message's text. */
  accessor(capped = true, fields: Partial<OutlookConfig> = {}): OutlookAccessor {
    return new OutlookAccessor(this.config(fields), () => capped)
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
