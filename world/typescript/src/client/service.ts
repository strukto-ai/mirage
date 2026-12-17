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
import type { JsonValue } from '../engine/types.ts'
import { armResponse } from './run.ts'
import type { Account, ResponseOptions, Run, Where } from './run.ts'

type Row = Record<string, JsonValue>

/** Tables for one service account. Reads always return an array. */
export class State {
  constructor(private readonly raw: Account) {}

  /** Rows whose columns match the filter, in table order. */
  get<T = Row>(table: string, where: Where = {}): Promise<T[]> {
    return this.raw.rows<T>(table, where)
  }

  /** Append one row or an array of rows. */
  insert(table: string, rows: Row | Row[]): Promise<void> {
    return this.raw.addRows({ [table]: Array.isArray(rows) ? rows : [rows] })
  }

  /** Set fields on matching rows and return the count changed. */
  update(table: string, options: { where: Where; values: Row }): Promise<number> {
    return this.raw.changeRows(table, options.where, options.values)
  }

  /** Delete matching rows, or all rows when unfiltered, and return the count. */
  delete(table: string, where: Where = {}): Promise<number> {
    return this.raw.removeRows(table, where)
  }
}

/** One response rule in the account where it was registered. */
export class ResponseHandle {
  readonly id = randomUUID()

  constructor(private readonly raw: Account) {}

  /** Cancel remaining uses. Returns false if none are pending. */
  async remove(): Promise<boolean> {
    const result = await this.raw.call<{ removed: boolean }>('DELETE', `/_world/faults/${this.id}`)
    return result.removed
  }
}

/** One account's state and responses in a running world. */
export class Service {
  readonly raw: Account
  readonly url: string
  readonly origin: string
  readonly account: string | undefined
  readonly state: State

  constructor(run: Run, account?: string) {
    this.raw = run.account(account)
    this.url = run.url
    this.origin = run.origin
    this.account = this.raw.selected
    this.state = new State(this.raw)
  }

  /** Override the next matching agent requests before they change state. */
  async response(method: string, route: string, options: ResponseOptions): Promise<ResponseHandle> {
    const handle = new ResponseHandle(this.raw)
    await armResponse(this.raw, method, route, options, handle.id)
    return handle
  }

  /** Remove all response rules for this account, keeping its data. */
  clearResponses(): Promise<void> {
    return this.raw.clearAnswers()
  }
}
