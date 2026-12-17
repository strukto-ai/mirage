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

import { isPlainObject } from '../utils/records.ts'
import { checkConnectionName } from './config.ts'
import { InvalidConnection } from './errors.ts'
import type { Connection } from './types.ts'
import { validateConnection } from './validation.ts'

function checked(
  connections: Readonly<Record<string, Connection>> | undefined,
): Record<string, Connection> {
  if (connections === undefined) return {}
  if (!isPlainObject(connections)) throw new InvalidConnection('connections must be a mapping')
  return Object.fromEntries(
    Object.entries(connections).map(([name, account]) => {
      checkConnectionName(name)
      if (
        !isPlainObject(account) ||
        typeof account.type !== 'string' ||
        !isPlainObject(account.fields)
      )
        throw new InvalidConnection('invalid connection')
      validateConnection(account.type, account.fields)
      return [name, { type: account.type, fields: structuredClone(account.fields) }]
    }),
  )
}

/** Host credentials retained by one live workspace for tool registrations. */
export class ConnectionRegistry {
  #accounts: Record<string, Connection>

  constructor(connections: Readonly<Record<string, Connection>> | undefined) {
    this.#accounts = checked(connections)
  }

  /** Include accounts scoped to this call without replacing an existing one. */
  forRegistration(
    extra: Readonly<Record<string, Connection>> | undefined,
  ): Readonly<Record<string, Connection>> {
    const batch = checked(extra)
    for (const name of Object.keys(batch)) {
      if (Object.hasOwn(this.#accounts, name))
        throw new InvalidConnection(`duplicate connection '${name}'`)
    }
    return { ...this.#accounts, ...batch }
  }

  /** Release the retained credentials when the workspace closes. */
  close(): void {
    this.#accounts = {}
  }
}
