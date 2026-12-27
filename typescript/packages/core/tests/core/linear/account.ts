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

import { LinearClient } from '../../../src/core/linear/client.ts'
import { HttpLinearTransport } from '../../../src/core/linear/graphql.ts'
import { LinearConfig } from '../../../src/core/linear/config.ts'
import { Run, type JsonValue } from '../../fixtures/simworld_server.ts'

const KEY = 'lin_api_unit'
const FIXTURE = 'unit'
export const GRAPHQL = '/graphql'
// The operation a GraphQL document names, as the fake routes it.
const OPERATION = /(?:query|mutation)\s+(\w+)/

type Row = Record<string, JsonValue>

interface ScopeOptions {
  teamIds?: readonly string[]
}

/**
 * One Linear workspace on the integ Linear fake, in the world a fixture seeds,
 * and the reads a test checks it by.
 *
 * The unit world (integ/fixtures/linear/unit/): Engineering (TEAM1, ENG)
 * with states Todo (ST1) and In Review (ST2), labels bug (L1) and chore (L2),
 * member Alice (USER1), project Mount (PROJ1), cycle Cycle 1 (CYC1), document
 * Spec (DOC1), and issues ENG-1 (ISSUE1: Alice's, labelled bug, in Mount and
 * Cycle 1, one comment CMT1) and ENG-2 (ISSUE2, labelled chore and bug);
 * Finance (TEAM2, FIN) with member Eve (U9) and issue FIN-9 (ISSUE9).
 */
export class LinearAccount {
  readonly run: Run

  constructor(origin: string) {
    this.run = new Run(origin, { Authorization: KEY })
  }

  /** Seed the run afresh with a fixture's world and record its requests. */
  async reset(fixture = FIXTURE): Promise<void> {
    await this.run.call('POST', '/reset', { json: { fixture } })
    await this.run.recordRequests()
  }

  /** A CLI config on the workspace. */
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

  /** A Mirage client on the workspace. */
  client(options: ScopeOptions = {}): LinearClient {
    return new LinearClient(this.transport(), options)
  }

  /** The data Linear answers one GraphQL document with, asked as another client does. */
  async ask(query: string, variables: Row = {}): Promise<Row> {
    const answer = await this.run.call<{ data: Row }>('POST', GRAPHQL, {
      json: { query, variables },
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
