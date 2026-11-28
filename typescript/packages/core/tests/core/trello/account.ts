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

import { TrelloAccessor } from '../../../src/accessor/trello.ts'
import { HttpTrelloTransport } from '../../../src/core/trello/client.ts'
import { TrelloConfig } from '../../../src/core/trello/config.ts'
import { KitRun, type JsonValue } from '../../fixtures/kit_fake.ts'

export const KEY = 'unit-key'
export const TOKEN = 'unit-token'
const FIXTURE = 'unit'
export const WORKSPACES = '/members/me/organizations'
export const BOARDS = '/organizations/:workspace/boards'
export const BOARD = '/boards/:board'
export const LISTS = '/boards/:board/lists'
export const LIST = '/lists/:list'
export const CARDS = '/lists/:list/cards'
export const CARD = '/cards/:card'
export const ACTIONS = '/cards/:card/actions'
export const SEARCH = '/search'
// The unit world's directories, under a mount's root.
export const ACME = 'workspaces/Acme__w1'
export const ROADMAP = `${ACME}/boards/Roadmap__b1`
export const DOING = `${ROADMAP}/lists/Doing__l1`
export const FIX_BUG = `${DOING}/cards/fix_bug__c1`
// What each lookup the event hook makes is called, by its route.
const LOOKUPS: Record<string, string> = {
  [WORKSPACES]: 'workspaces',
  [BOARD]: 'board',
  [CARD]: 'card',
  [LIST]: 'list',
}

export interface ScopeOptions {
  workspaceId?: string
  boardIds?: readonly string[]
}

interface Listed {
  requests: { method: string; path: string; route: string }[]
}

type Row = Record<string, JsonValue>

/**
 * One Trello account on the integ Trello fake, in the world a fixture seeds,
 * and the reads a test checks it by.
 *
 * The unit world (integ/fixtures/trello/unit.json): workspace Acme (w1) with
 * board Roadmap (b1: members alice m1 and bob m2, label bug lb1) and Secret
 * (b2: list Todo l9, card Payroll c9); Roadmap's list Doing (l1) holds fix bug
 * (c1, alice's, labelled bug, with two comments, the newer first), Write notes
 * (c2) and Docs (c3), each with a link in its description, and Done (l2) is
 * empty. Workspace Beta (w2) holds board Ideas (b3, list Next l3, card Plan
 * c5). The events world (events.json): Acme's Roadmap with To Do (l1, card
 * Ship it c1) and Done (l2).
 */
export class TrelloAccount {
  readonly run: KitRun

  constructor(origin: string) {
    this.run = new KitRun(origin, {})
  }

  /** Seed the run afresh with a fixture's world and record its requests. */
  async reset(fixture = FIXTURE): Promise<void> {
    await this.run.call('POST', '/reset', { json: { fixture } })
    await this.run.recordRequests()
  }

  /** A mount config on the account. */
  config(options: ScopeOptions = {}): TrelloConfig {
    return TrelloConfig.parse({
      apiKey: KEY,
      apiToken: TOKEN,
      baseUrl: this.run.url,
      ...options,
    }) as TrelloConfig
  }

  /** The real HTTP transport onto the account. */
  transport(): HttpTrelloTransport {
    return new HttpTrelloTransport({ apiKey: KEY, apiToken: TOKEN, baseUrl: this.run.url })
  }

  /** A Mirage accessor on the account. */
  accessor(options: ScopeOptions = {}): TrelloAccessor {
    return new TrelloAccessor(this.transport(), options)
  }

  /** A card, as Trello answers it. */
  async card(cardId: string): Promise<Row> {
    return this.run.call<Row>('GET', `/cards/${cardId}`)
  }

  /** A workspace, as Trello lists it. */
  async workspace(workspaceId: string): Promise<Row> {
    const listed = await this.run.call<Row[]>('GET', '/members/me/organizations')
    const found = listed.find((w) => w.id === workspaceId)
    if (found === undefined) throw new Error(`no workspace ${workspaceId}`)
    return found
  }

  /** Change a card, as another client does. */
  async updateCard(cardId: string, fields: Record<string, string>): Promise<void> {
    await this.run.call('PUT', `/cards/${cardId}?${new URLSearchParams(fields).toString()}`)
  }

  /** The query of each search asked since recording started. */
  async searches(): Promise<string[]> {
    return (await this.run.params('GET', SEARCH)).map((p) => p.query ?? '')
  }

  /**
   * Answer the next searches, in order, with `bodies`: Trello's own JSON, or
   * text it sent as written.
   */
  async answerSearches(...bodies: (JsonValue | Uint8Array)[]): Promise<void> {
    for (const body of bodies) await this.run.answerNext('GET', SEARCH, 200, body)
  }

  private async listed(): Promise<Listed['requests']> {
    return (await this.run.call<Listed>('GET', '/_kit/requests')).requests
  }

  /** Each workspace, board, card and list lookup since recording started. */
  async lookups(): Promise<string[]> {
    const named: string[] = []
    for (const r of await this.listed()) {
      const name = r.method === 'GET' ? LOOKUPS[r.route] : undefined
      if (name === 'workspaces') named.push(name)
      else if (name !== undefined) named.push(`${name} ${r.path.split('/').at(-1) ?? ''}`)
    }
    return named
  }

  /** The path of each request to `route` since recording started. */
  async paths(route: string, method = 'GET'): Promise<string[]> {
    return (await this.listed())
      .filter((r) => r.method === method && r.route === route)
      .map((r) => r.path)
  }

  /** Each request since recording started that was not a read. */
  async writes(): Promise<string[]> {
    return (await this.run.requests()).filter((r) => !r.startsWith('GET '))
  }

  /** How many requests went to `route` since recording started. */
  async count(route: string, method = 'GET'): Promise<number> {
    return (await this.run.params(method, route)).length
  }

  /** Drop the run. */
  async close(): Promise<void> {
    await this.run.close()
  }
}
