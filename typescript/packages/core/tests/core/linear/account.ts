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

import { LinearAccessor } from '../../../src/accessor/linear.ts'
import { HttpLinearTransport } from '../../../src/core/linear/client.ts'
import { LinearConfig } from '../../../src/core/linear/config.ts'
import { KitRun, type JsonValue } from '../../fixtures/kit_fake.ts'

export const KEY = 'lin_api_unit'
const FIXTURE = 'unit'
export const GRAPHQL = '/graphql'
// The unit world's directories, under a mount's root.
export const ENG = 'teams/ENG__Engineering__TEAM1'
export const ISSUE_DIR = `${ENG}/issues/ENG-1__ISSUE1`
// The operation a GraphQL document names, as the fake routes it.
const OPERATION = /(?:query|mutation)\s+(\w+)/

type Row = Record<string, JsonValue>

export interface ScopeOptions {
  teamIds?: readonly string[]
}

/**
 * One Linear workspace on the integ Linear fake, in the world a fixture seeds,
 * and the reads a test checks it by.
 *
 * The unit world (integ/fixtures/linear/unit.json): Engineering (TEAM1, ENG)
 * with states Todo (ST1) and In Review (ST2), labels bug (L1) and chore (L2),
 * member Alice (USER1), project Mount (PROJ1), cycle Cycle 1 (CYC1), document
 * Spec (DOC1), and issues ENG-1 (ISSUE1: Alice's, labelled bug, in Mount and
 * Cycle 1, one comment CMT1) and ENG-2 (ISSUE2, labelled chore and bug);
 * Finance (TEAM2, FIN) with member Eve (U9) and issue FIN-9 (ISSUE9). The
 * search world (search.json): Engineering (T1) with ENG-1 "Fix the login
 * page" (Todo), ENG-2 "Write release notes" (Blocked), ENG-3 "Docs" (a link in
 * its description) and documents Search plan (D1) and Runbook (D2). The
 * events world (events.json): Engineering (t1) with ENG-9 (i9), and
 * Operations (t2), where i1 now sits as OPS-3.
 */
export class LinearAccount {
  readonly run: KitRun

  constructor(origin: string) {
    this.run = new KitRun(origin, { Authorization: KEY })
  }

  /** Seed the run afresh with a fixture's world and record its requests. */
  async reset(fixture = FIXTURE): Promise<void> {
    await this.run.call('POST', '/reset', { json: { fixture } })
    await this.run.recordRequests()
  }

  /** A mount config on the workspace. */
  config(options: ScopeOptions = {}): LinearConfig {
    return LinearConfig.parse({
      apiKey: KEY,
      baseUrl: `${this.run.url}${GRAPHQL}`,
      ...options,
    }) as LinearConfig
  }

  /** The real HTTP transport onto the workspace. */
  transport(): HttpLinearTransport {
    return new HttpLinearTransport({ apiKey: KEY, baseUrl: `${this.run.url}${GRAPHQL}` })
  }

  /** A Mirage accessor on the workspace. */
  accessor(options: ScopeOptions = {}): LinearAccessor {
    return new LinearAccessor(this.transport(), options)
  }

  /** The data Linear answers one operation with, asked as another client does. */
  async ask(operation: string, variables: Row = {}): Promise<Row> {
    const answer = await this.run.call<{ data: Row }>('POST', GRAPHQL, {
      json: { query: `query ${operation} { }`, variables },
    })
    return answer.data
  }

  /** Each operation asked since recording started, with its variables. */
  async asked(): Promise<[string, Row][]> {
    return ((await this.run.bodies('POST', GRAPHQL)) as Row[]).map((body) => {
      const query = typeof body.query === 'string' ? body.query : ''
      const variables = (body.variables ?? {}) as Row
      return [OPERATION.exec(query)?.[1] ?? '', variables]
    })
  }

  /** How many times `operation` was asked since recording started. */
  async count(operation: string): Promise<number> {
    return (await this.asked()).filter(([name]) => name === operation).length
  }

  /** Drop the run. */
  async close(): Promise<void> {
    await this.run.close()
  }
}
